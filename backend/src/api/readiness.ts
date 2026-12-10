import { assertProductionSafety, config, environmentReport, isProduction, isPublishedSecret } from '../config.ts';
import { lastSelfReach } from '../ops/selfreach.ts';
import * as conversions from '../site/conversions.ts';
import { signingPosition } from '../identity/secrets.ts';
import { QualifiedTrust } from '../signing/cades.ts';
import { trustedListsStatus } from '../signing/trustedlist.ts';
import { AgreementSeal, remoteSealState } from '../signing/pades.ts';
import { parseTrustedProxies } from './clientaddress.ts';

/**
 * What this deployment actually has configured.
 *
 * The platform already knew all of this. `assertProductionSafety` computes it at
 * boot and prints it to a log nobody reads again, and `config.ts` holds the
 * values — so the one person whose job is to fix a half-configured deployment
 * had no way to see its state without SSH access to the box. That is how a
 * deployment sits for a day with a payment rail keyed on one side, an operator
 * address nobody set, and a ledger writing to nothing.
 *
 * The rule this module exists under, and the reason it is a separate file rather
 * than a handful of booleans in a route: **it reports whether a value is set and
 * never what it is.** No secret, no key, no password and no connection string
 * crosses this boundary, including in a `detail` string. A readiness screen that
 * leaks the thing it is reporting on is worse than no readiness screen. The env
 * var *names* are published deliberately — they are documentation, they are in
 * `.env.example` already, and an operator cannot fix what they cannot name.
 *
 * Three states, because two is a lie:
 *
 * - `CONFIGURED` — set, and usable.
 * - `NOT_SET` — absent. The feature is off, and the platform behaves correctly
 *   without it.
 * - `DEGRADED` — present and wrong, or present on one side only. This is the
 *   state that matters: a Stripe key with no webhook secret takes money and
 *   credits nothing, and it looks configured from every angle except this one.
 *
 * Nothing here is a latency, a percentage or an uptime figure. The platform does
 * not measure those, and inventing them is what makes a status page furniture.
 */

export type CapabilityState = 'CONFIGURED' | 'NOT_SET' | 'DEGRADED';

export type Capability = {
  key: string;
  label: string;
  /** The deployment is not fit to hold a paying customer without this. */
  critical: boolean;
  state: CapabilityState;
  /** What the current state means operationally. Never contains a value. */
  detail: string;
  /** The variables that govern it, by name. Never their contents. */
  env: string[];
};

export type Readiness = {
  at: string;
  environment: string;
  production: boolean;
  /** Boot-time warnings from `assertProductionSafety`, verbatim. */
  warnings: string[];
  configured: number;
  degraded: number;
  /** Critical capabilities not yet configured — the go-live blocker list. */
  blocking: string[];
  capabilities: Capability[];
  /**
   * Every variable this process reads, and what it actually received.
   *
   * The capability list above says what works; this says what arrived. They
   * answer different questions, and the second one is what catches a variable
   * set under a misspelt name, scoped to the wrong environment, or truncated by
   * a paste that swallowed the end of the line — all of which look like "not
   * configured" from the capability view with no way to tell them apart.
   */
  variables: ReturnType<typeof environmentReport>;
};

/** Both halves, one half, or neither — the shape every payment rail has. */
function pair(
  key: string,
  label: string,
  a: string,
  b: string,
  env: string[],
  wired: string,
  half: string,
  absent: string,
): Capability {
  const state: CapabilityState = a !== '' && b !== '' ? 'CONFIGURED' : a === '' && b === '' ? 'NOT_SET' : 'DEGRADED';
  return {
    key,
    label,
    critical: false,
    state,
    detail: state === 'CONFIGURED' ? wired : state === 'DEGRADED' ? half : absent,
    env,
  };
}

/**
 * The seal on executed agreements. Configured and unreadable, mismatched or
 * expired is DEGRADED, not CONFIGURED: finalisation would fail on it.
 */
function agreementSeal(now: Date) {
  const seal = new AgreementSeal();
  const base = { key: 'agreements.seal', label: 'Seal on executed agreements', critical: false, env: ['AGREEMENT_SEAL_KEY_PEM', 'AGREEMENT_SEAL_CERT_PEM', 'AGREEMENT_SEAL_CSC_URL', 'AGREEMENT_SEAL_CSC_CREDENTIAL_ID', 'AGREEMENT_SEAL_CSC_TOKEN'] };
  if (!seal.configured) {
    return { ...base, state: 'NOT_SET' as const, detail: 'No seal key and certificate. Executed agreements are kept and their hashes are on the ledger, but the PDF carries no digital seal a reader can check, and an agreement cannot be issued for advanced signatures.' };
  }
  if (seal.remote) {
    // The credential is read from the signing service at start and on use; this reports the last reading.
    const state = remoteSealState();
    if (!state) return { ...base, state: 'DEGRADED' as const, detail: `The seal key is at ${config.agreements.sealCscUrl}, and its credential has not been read yet.` };
    if (state.error || !state.description) return { ...base, state: 'DEGRADED' as const, detail: `The seal key at the signing service cannot be used (read ${state.at}): ${state.error ?? 'no certificate'}. Finalisation waits and retries.` };
    const described = state.description;
    if (now.toISOString() > described.validTo || now.toISOString() < described.validFrom) {
      return { ...base, state: 'DEGRADED' as const, detail: `The seal certificate is valid from ${described.validFrom} to ${described.validTo}; finalisation is refused outside that.` };
    }
    return {
      ...base,
      state: 'CONFIGURED' as const,
      detail: `Executed agreements are sealed (PAdES) with a key held by ${described.service} and used through its signing API, by ${described.subject}, issued by ${described.issuer}, until ${described.validTo.slice(0, 10)}. ${described.qualified ? 'A qualified electronic seal: the certificate is a qualified certificate for seals with its key in a qualified signature creation device.' : 'Not a qualified seal: the certificate does not declare itself a qualified certificate for seals with its key in a qualified device.'} SHA-256 fingerprint ${described.fingerprint256}.`,
    };
  }
  try {
    const described = seal.describe();
    if (now.toISOString() > described.validTo || now.toISOString() < described.validFrom) {
      return { ...base, state: 'DEGRADED' as const, detail: `The seal certificate is valid from ${described.validFrom} to ${described.validTo}; finalisation is refused outside that.` };
    }
    return {
      ...base,
      state: 'CONFIGURED' as const,
      detail: `Executed agreements are sealed (PAdES) by ${described.subject}, ${described.selfSigned ? 'a self-signed certificate checked by its fingerprint' : `issued by ${described.issuer}`}, until ${described.validTo.slice(0, 10)}. SHA-256 fingerprint ${described.fingerprint256}.`,
    };
  } catch (error) {
    return { ...base, state: 'DEGRADED' as const, detail: `The seal is configured and cannot be used: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** The qualified trust services whose signatures agreements accept: configured, and read from the trusted lists. */
function qualifiedServices(now: Date) {
  const anchors = new QualifiedTrust().anchors();
  const listed = trustedListsStatus();
  const base = { key: 'agreements.qualifiedTrust', label: 'Qualified signature services trusted', critical: false, env: ['QUALIFIED_TRUSTED_LISTS', 'QUALIFIED_TRUSTED_LIST_SIGNERS_PEM', 'QUALIFIED_TRUST_ANCHORS_PEM', 'AGREEMENT_TSA_URL', 'AGREEMENT_TSA_TRUST_PEM'] };
  const lists = listed.lists.length
    ? ` From the trusted lists: ${listed.signing} qualified CA${listed.signing === 1 ? '' : 's'} and ${listed.timestamping} time-stamping service${listed.timestamping === 1 ? '' : 's'} granted, read ${listed.refreshedAt ?? ''} from ${listed.lists.map((list) => `${list.territory} (${list.kind === 'LIST_OF_LISTS' ? 'list of lists' : 'trusted list'}, signed by ${list.signer}, next update ${list.nextUpdate.slice(0, 10)})`).join('; ')}.`
    : '';
  const failing = listed.errors.length ? ` ${listed.errors.length} list${listed.errors.length === 1 ? '' : 's'} could not be read: ${listed.errors.map((entry) => `${entry.url} — ${entry.error}`).join('; ')}.` : '';
  if (!anchors.length && !listed.signing) {
    if (listed.configured) return { ...base, state: 'DEGRADED' as const, detail: `The trusted lists are configured and no granted qualified CA could be read from them, so no qualified signature is accepted.${failing}` };
    return { ...base, state: 'NOT_SET' as const, detail: 'No qualified trust service is trusted, so no agreement can be issued for qualified signatures (and a Scottish contract that must be self-proving is executed outside the platform). Set QUALIFIED_TRUSTED_LISTS with the certificates that sign them, or QUALIFIED_TRUST_ANCHORS_PEM.' };
  }
  const lapsed = anchors.filter((anchor) => anchor.validTo < now.toISOString());
  if (lapsed.length) return { ...base, state: 'DEGRADED' as const, detail: `${lapsed.length} of the ${anchors.length} trusted certificates has expired: ${lapsed.map((anchor) => anchor.subject).join('; ')}. Replace it from the current trusted list.` };
  if (failing) return { ...base, state: 'DEGRADED' as const, detail: `Qualified signatures are accepted, but not every trusted list is current.${failing}${lists}` };
  const stamping = config.agreements.tsaUrl
    ? new QualifiedTrust().stamps
      ? ` A signature that arrives without a time-stamp is stamped by ${config.agreements.tsaUrl}.`
      : ` AGREEMENT_TSA_URL is set but AGREEMENT_TSA_TRUST_PEM names no certificate to check its tokens against, so nothing is stamped.`
    : ' No time-stamping authority is configured: a signature without its own time-stamp is validated as at its receipt.';
  const configured = anchors.length ? `Qualified signatures are accepted from ${anchors.length} configured service certificate${anchors.length === 1 ? '' : 's'}: ${anchors.map((anchor) => anchor.subject).join('; ')}.` : 'Qualified signatures are accepted from the trusted lists.';
  return { ...base, state: 'CONFIGURED' as const, detail: `${configured}${lists} Revocation is asked of each certificate’s OCSP responder, then its revocation list, and the answers are kept with the signature.${stamping}` };
}

export function readiness(now = new Date()): Readiness {
  const production = isProduction();
  const providers = [
    ['OPENAI', config.ai.openaiKey],
    ['GEMINI', config.ai.geminiKey],
    ['ANTHROPIC', config.ai.anthropicKey],
  ] as const;
  const keyed = providers.filter(([, key]) => key !== '').map(([name]) => name);
  // What the last journey out through DNS, the proxy and the certificate
  // found. Undefined before anything has opened the front door this boot.
  const reach = lastSelfReach();
  // The release hour, printed the way an operator reads a clock, and the days
  // it is eligible on. Empty is every day, which is what unset has always meant.
  const hour = String(config.marketing.releaseHourUtc).padStart(2, '0');
  const dayNames = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const cadence =
    config.marketing.releaseDaysUtc.length === 0
      ? 'every day'
      : config.marketing.releaseDaysUtc
          .map((day) => dayNames[day])
          .filter((name): name is string => name !== undefined && name !== '')
          .join(', ');
  // Somewhere for a published post to be announced. Any one of the three is enough.
  const announced =
    config.marketing.announceTo !== '' || config.marketing.linkedinAccessToken !== '' || config.marketing.xAccessToken !== '';

  const capabilities: Capability[] = [
    {
      key: 'ledger.journal',
      label: 'Ledger durability',
      critical: true,
      state: config.ledger.journalPath === '' ? 'NOT_SET' : config.ledger.fsync ? 'CONFIGURED' : 'DEGRADED',
      detail:
        config.ledger.journalPath === ''
          ? 'The ledger is in memory only. Every record is lost on restart.'
          : config.ledger.fsync
            ? 'Every event is appended to the journal and flushed to disk before it is acknowledged.'
            : 'The journal is written but not flushed — an event can be acknowledged before it reaches the disk.',
      env: ['LEDGER_JOURNAL_PATH', 'LEDGER_JOURNAL_FSYNC'],
    },
    {
      key: 'ledger.store',
      label: 'Ledger store',
      // Not critical: the journal on the volume is a complete, durable answer
      // for one instance, and a deployment without Postgres is not degraded by
      // not having it. What is critical is a store that is configured and
      // cannot be reached, and that refuses boot rather than reporting here.
      critical: false,
      state:
        config.ledger.postgresMode === 'off'
          ? 'NOT_SET'
          : config.postgres.host === ''
            ? 'DEGRADED'
            : 'CONFIGURED',
      detail:
        config.ledger.postgresMode === 'off'
          ? 'The record lives in the journal on this volume alone. A new host starts from a backup of that file.'
          : config.postgres.host === ''
            ? `LEDGER_POSTGRES_MODE is "${config.ledger.postgresMode}" and POSTGRES_HOST is not set, so the store cannot be reached and the process will not have started.`
            : config.ledger.postgresMode === 'primary'
              ? `Every event is shipped to Postgres at ${config.postgres.host}, in order, and a new host replays from there. The journal is the local write-ahead log.`
              : config.ledger.postgresMode === 'follower'
                ? `This process follows Postgres at ${config.postgres.host}: it replayed the record at boot, polls every ${config.ledger.followIntervalMs}ms for what the primary ships, answers reads and refuses every write (503 LEDGER_FOLLOWER). Promote it by restarting with LEDGER_POSTGRES_MODE=primary once the primary has stopped.`
                : `Every event is shipped to Postgres at ${config.postgres.host} beside the journal, which is still what a restart replays. Switch to "primary" once the two agree.`,
      env: ['LEDGER_POSTGRES_MODE', 'POSTGRES_HOST', 'POSTGRES_PASSWORD'],
    },
    {
      key: 'auth.secret',
      label: 'Session signing secret',
      critical: true,
      // The default is a published string. On a deployment that keeps it, anyone
      // who has read this repository can mint a session for any role.
      state: isPublishedSecret(config.auth.jwtSecret) ? 'DEGRADED' : 'CONFIGURED',
      detail:
        isPublishedSecret(config.auth.jwtSecret)
          ? 'Still a published value (the development default or the example placeholder) — anyone holding it can forge a session for any role.'
          : `A deployment-specific secret is set (key id ${signingPosition().kid}); sessions, evidence links, export tags, unsubscribe and sign-up links each sign under their own key derived from it. ` +
            (signingPosition().rotationInProgress
              ? `A rotation is in progress: ${signingPosition().previous.join(', ')} still verif${signingPosition().previous.length === 1 ? 'ies' : 'y'} and nothing is signed under it. Drop GATEWAY_JWT_SECRET_PREVIOUS once nothing signed under it is still in circulation.`
              : 'No previous secret is accepted.'),
      env: ['GATEWAY_JWT_SECRET', 'GATEWAY_JWT_SECRET_PREVIOUS'],
    },
    {
      key: 'platform.operator',
      label: 'Platform operator',
      critical: true,
      state: config.platform.operatorEmail === '' ? 'NOT_SET' : 'CONFIGURED',
      detail:
        config.platform.operatorEmail === ''
          ? 'No operator address. If this deployment has no operator yet, nobody can sign in and no tenancy can be created.'
          : 'An operator is ensured at boot for the configured address. Sign-in is an emailed one-time code.',
      env: ['PLATFORM_OPERATOR_EMAIL', 'PLATFORM_OPERATOR_NAME'],
    },
    {
      key: 'auth.enforcement',
      label: 'Authorisation enforcement',
      critical: true,
      state:
        config.auth.required && config.authz.rbac && config.authz.abac && config.authz.scopes ? 'CONFIGURED' : 'DEGRADED',
      detail:
        config.auth.required && config.authz.rbac && config.authz.abac && config.authz.scopes
          ? 'Authentication, RBAC, ABAC and scopes are all enforced on every protected route.'
          : 'One of authentication, RBAC, ABAC or scopes is switched off. The platform is not enforcing its own permission model.',
      env: ['GATEWAY_REQUIRE_AUTH', 'GATEWAY_RBAC_ENABLED', 'GATEWAY_ABAC_ENABLED', 'GATEWAY_SCOPES_ENABLED'],
    },
    {
      key: 'evidence.store',
      label: 'Evidence store',
      critical: true,
      state: config.evidence.storePath === '' ? 'NOT_SET' : 'CONFIGURED',
      detail:
        config.evidence.storePath === ''
          ? 'Hashes only — the platform records that a document was the evidence and does not hold the document. The chain lasts as long as whoever else still has the file.'
          : process.env.EVIDENCE_STORE_PATH
            ? 'Files follow their hashes into a tenant-scoped store, so the record carries its own evidence.'
            : 'Files follow their hashes into a tenant-scoped store beside the ledger journal, on the same volume (EVIDENCE_STORE_PATH is unset, so the location is derived from LEDGER_JOURNAL_PATH).',
      env: ['EVIDENCE_STORE_PATH', 'EVIDENCE_MAX_BYTES'],
    },
    {
      key: 'evidence.encryption',
      label: 'Evidence encryption at rest',
      // Critical, and it was not listed at all: the master key never appeared
      // here, so a deployment holding every customer's photographs and signed
      // instructions in the clear reported no blocker. A stolen volume, or a
      // backup copy on the same host, is a readable archive without it.
      critical: true,
      state: config.evidence.masterKey !== '' ? 'CONFIGURED' : config.evidence.storePath === '' ? 'NOT_SET' : 'DEGRADED',
      detail:
        config.evidence.masterKey !== ''
          ? 'Every file in the evidence store is sealed under a per-tenant key wrapped by the master key. A copied volume is ciphertext.'
          : config.evidence.storePath === ''
            ? 'No evidence store, so nothing to seal.'
            : 'Files are stored in the clear. A stolen volume or a backup copy is a readable archive of every customer\'s site photographs, signed instructions and scanned contracts. Set the key from a secret manager, never from a file on the evidence volume.',
      env: ['EVIDENCE_MASTER_KEY'],
    },
    {
      key: 'demo.tenancy',
      label: 'Demonstration tenancy',
      critical: false,
      // Not a blocker: a public sandbox is a deliberate marketing choice. Listed
      // because on a production deployment it hands any anonymous visitor a
      // working sign-in and a wallet to spend. It can no longer be inherited —
      // the default is off — so a deployment reporting it open was switched on
      // by somebody, which is the point.
      state: !config.demo.enabled ? 'NOT_SET' : production ? 'DEGRADED' : 'CONFIGURED',
      detail: !config.demo.enabled
        ? 'Switched off, which is the default. No sandbox identity exists to be signed into.' +
          (config.demonstrationUrl
            ? ` The public site sends visitors to the sandbox at ${config.demonstrationUrl} instead.`
            : ' DEMONSTRATION_URL is empty, so the public site offers the guided session and the trial and does not ' +
              'mention a sandbox at all. It used to describe one it had no address for, which is how a visitor came ' +
              'to report that the demonstration accounts were nowhere to be found. Run the sandbox as its own ' +
              'deployment (deploy/compose.demo.yaml) and name it here to send people there.')
        : production
          ? 'Open in production: any anonymous visitor can sign into the demonstration tenancy and spend its AI wallet. Right for a public sandbox; wrong beside real customer records.'
          : 'Open. Any visitor can sign into the seeded demonstration as any role.',
      env: ['DEMO_TENANCY_ENABLED', 'DEMO_ACU_CREDIT_MINOR', 'DEMONSTRATION_URL'],
    },
    {
      key: 'signing.key',
      label: 'Signature witness',
      critical: false,
      state: config.signing.privateKeyPem === '' ? 'NOT_SET' : 'CONFIGURED',
      detail:
        config.signing.privateKeyPem === ''
          ? 'No signing key, so every signature request is refused. Generating one at boot would be worse: every signature ever made would fail verification after the next restart.'
          : 'An Ed25519 key is loaded. The platform can witness a signature and the witness survives a restart.',
      env: ['SIGNING_PRIVATE_KEY_PEM'],
    },
    agreementSeal(now),
    qualifiedServices(now),
    {
      key: 'transport.trustedProxies',
      label: 'Client address behind a proxy',
      // Critical exactly when the operator has declared a proxy in front: then
      // an empty range means every request in the world shares one login
      // bucket. With nothing declared it stays advisory, because with nothing
      // in front the socket address is the client.
      critical: ['REVERSE_PROXY', 'LOAD_BALANCER', 'SERVICE_MESH'].includes(config.transport.termination),
      state:
        parseTrustedProxies(config.transport.trustedProxyCidrs).rejected.length > 0
          ? 'DEGRADED'
          : config.transport.trustedProxyCidrs === ''
            ? 'NOT_SET'
            : 'CONFIGURED',
      detail:
        parseTrustedProxies(config.transport.trustedProxyCidrs).rejected.length > 0
          ? `Some entries could not be read: ${parseTrustedProxies(config.transport.trustedProxyCidrs).rejected.join(', ')}. ` +
            'Those ranges are not trusted, so requests arriving through them are rate limited as if they came from the proxy.'
          : config.transport.trustedProxyCidrs === ''
            ? 'Rate limits are keyed on the socket address. Correct with nothing in front of this process — but behind a ' +
              'reverse proxy every request in the world shares one bucket, so one client can exhaust the budget for ' +
              'everybody and the login limit stops being per-address.'
            : `${parseTrustedProxies(config.transport.trustedProxyCidrs).blocks.length} range(s) trusted. Requests through ` +
              'them are rate limited on the forwarded client address rather than on the proxy.',
      env: ['TRUSTED_PROXY_CIDRS'],
    },
    pair(
      'payments.card',
      'Card payments',
      config.stripe.secretKey,
      config.stripe.webhookSecret,
      ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_SUCCESS_URL', 'STRIPE_CANCEL_URL'],
      'Checkout can be opened and settlements are verified before anything is credited.',
      'Keyed on one side only. A secret key with no webhook secret takes the money and has no verified way to be told, so the checkout route stays disabled until both are present.',
      'Not configured. The card checkout route refuses, which is the correct unconfigured state for a route that credits wallets.',
    ),
    pair(
      'payments.mobile',
      'Mobile money',
      config.koda.secretKey,
      config.koda.webhookSecret,
      ['KODA_SECRET_KEY', 'KODA_WEBHOOK_SECRET', 'KODA_USD_PER_GBP', 'KODA_OPERATORS'],
      'Mobile-money checkout can be opened and settlements are verified before anything is credited.',
      'Keyed on one side only, so the mobile-money checkout route stays disabled until both are present.',
      'Not configured. The mobile-money checkout route refuses.',
    ),
    {
      key: 'ai.providers',
      label: 'AI providers',
      critical: false,
      // The mode is the switch that decides whether a key is used at all. A
      // deployment holding three keys in local mode spends nothing and calls
      // nobody, which is a state worth naming rather than reporting as ready.
      state:
        config.ai.mode === 'production' && keyed.length > 0
          ? 'CONFIGURED'
          : config.ai.mode === 'production' && keyed.length === 0
            ? 'DEGRADED'
            : 'NOT_SET',
      detail:
        config.ai.mode !== 'production'
          ? `Mode is "${config.ai.mode}" — the deterministic engines serve every request and no provider is called, whatever keys are present.`
          : keyed.length > 0
            ? `Live calls enabled. Keyed: ${keyed.join(', ')}. Routing leads with the configured primaries and falls back through the rest.`
            : 'Mode is production and no provider key is set, so every AI request falls back to the deterministic engines.',
      env: ['AI_MODE', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'AI_REASONING_PROVIDER', 'AI_PERCEPTION_PROVIDER'],
    },
    /*
     * Each capability separately, because a deployment can be keyed and still
     * be unable to do half the work.
     *
     * `ai.providers` above reports whether *any* key is set, and a deployment
     * with Gemini alone reads as "live calls enabled" — while every reasoning
     * task silently falls back to the deterministic stand-in. That is exactly
     * what happened: drawings were read and measured correctly, and fifteen
     * lines came back unpriced saying the market had no view of them, because
     * nothing was configured to have one.
     *
     * A customer who cannot ask anybody for a fix has to be able to see this
     * before they start, not discover it in the middle of pricing a job. So
     * each capability says what it serves and what stops working without it.
     */
    ...(['REASONING', 'PERCEPTION'] as const).map((capability) => {
      const named = capability === 'REASONING' ? config.ai.reasoningProvider : config.ai.perceptionProvider;
      // A name the router has never heard of fails exactly like a missing key,
      // and reads as a mystery unless it is said out loud. A typo in one of
      // these two variables is the cheapest way to switch a capability off
      // without meaning to.
      const known = providers.some(([name]) => name === named);
      const served = known && keyed.includes(named as (typeof keyed)[number]);
      const selector = capability === 'REASONING' ? 'AI_REASONING_PROVIDER' : 'AI_PERCEPTION_PROVIDER';
      const does =
        capability === 'REASONING'
          ? 'Reading an invitation, taking a view on a market rate, drafting a response section and every other piece of reasoning'
          : 'Measuring a drawing, reading a title block and transcribing a scan';
      return {
        key: `ai.${capability.toLowerCase()}`,
        label: `AI — ${capability.toLowerCase()}`,
        critical: false,
        state: config.ai.mode !== 'production' ? 'NOT_SET' : served ? 'CONFIGURED' : 'DEGRADED',
        detail:
          config.ai.mode !== 'production'
            ? `Mode is "${config.ai.mode}", so the deterministic engines serve this and no provider is called.`
            : served
              ? `${does} goes to ${named}.`
              : known
                ? `${named} is named for this and holds no key, so ${does.toLowerCase()} has no model to ask. ` +
                  'Tasks that refuse a stand-in say so by name; the rest fall back to the deterministic engines and produce nothing useful.'
                : `${selector} is set to "${named}", which is not a provider this platform routes to. ` +
                  `Name one of ${providers.map(([name]) => name).join(', ')} — until then ${does.toLowerCase()} has no model to ask.`,
        env: known ? [selector, `${named}_API_KEY`] : [selector],
      } satisfies Capability;
    }),
    {
      key: 'ai.clearance',
      label: 'AI vendor clearance',
      critical: false,
      // Not critical in the go-live sense — a deployment with nothing cleared is
      // safe, it simply refuses the sensitive work. It is listed because the
      // refusal is otherwise discovered by a user mid-command rather than by an
      // operator reading a screen.
      state: Object.keys(config.ai.providerClearance).length > 0 ? 'CONFIGURED' : 'NOT_SET',
      detail:
        Object.keys(config.ai.providerClearance).length > 0
          ? `Set per vendor: ${Object.entries(config.ai.providerClearance)
              .map(([provider, level]) => `${provider} up to ${level}`)
              .join(', ')}. Anything else is capped at ${config.ai.defaultClearance}.`
          : `Nothing stated, so every vendor is capped at ${config.ai.defaultClearance}. Contracts, claims and safety records will not be sent to any provider — the request is refused rather than routed. Set this once the data processing agreement with each vendor is in place.`,
      env: ['AI_PROVIDER_CLEARANCE', 'AI_DEFAULT_CLEARANCE'],
    },
    {
      key: 'mail.transactional',
      label: 'Transactional email',
      critical: true,
      // Sign-in is an emailed one-time code and there is no password anywhere.
      // With no relay a production deployment cannot be signed into at all.
      state:
        config.smtp.host !== '' && config.smtp.user !== '' && config.smtp.pass !== ''
          ? 'CONFIGURED'
          : config.smtp.host === '' && config.smtp.user === '' && config.smtp.pass === ''
            ? 'NOT_SET'
            : 'DEGRADED',
      detail:
        config.smtp.host !== '' && config.smtp.user !== '' && config.smtp.pass !== ''
          ? `Login codes and account mail are sent as ${config.notifications.fromAddress}.`
          : config.smtp.host === ''
            ? 'No relay. Sign-in is an emailed one-time code and there is no password anywhere, so nobody can sign in to a production deployment without this.'
            : 'A relay is named but the credentials are incomplete, so every send will be refused by the server.',
      env: ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'NOTIFICATIONS_FROM_ADDRESS'],
    },
    {
      key: 'mail.newsletter',
      label: 'Weekly newsletter',
      critical: false,
      state: !config.newsletter.enabled ? 'NOT_SET' : config.smtp.host === '' ? 'DEGRADED' : 'CONFIGURED',
      detail: !config.newsletter.enabled
        ? 'Switched off. Nothing is sent, and no issue is composed.'
        : config.smtp.host === ''
          ? 'Armed with no relay configured — issues are recorded and never delivered.'
          : `Armed. A weekly issue goes to verified, opted-in recipients as ${config.newsletter.fromAddress}, each with a signed one-click unsubscribe.`,
      env: ['NEWSLETTER_ENABLED', 'NEWSLETTER_FROM_ADDRESS', 'NEWSLETTER_SEND_DAY_UTC', 'NEWSLETTER_SEND_HOUR_UTC'],
    },
    /*
     * The daily release, which is the one switch on this list whose "off" state
     * nothing else on the platform admitted to.
     *
     * A deployment with `MARKETING_RELEASE_ENABLED` unset publishes nothing,
     * ever. Every other surface reads healthy: the site serves, the library
     * compiles, the growth position renders, and the blog quietly stops at
     * whatever date somebody last pressed the button by hand. That is exactly
     * how three weeks passed with no post and no warning anywhere — the
     * capability list this module exists to be did not mention marketing at all.
     *
     * So it is named here, with the hour and the days, because an operator who
     * cannot find the switch cannot turn it on.
     */
    {
      key: 'site.marketing',
      label: 'Content release',
      critical: false,
      state: !config.marketing.releaseEnabled ? 'NOT_SET' : announced ? 'CONFIGURED' : 'DEGRADED',
      detail: !config.marketing.releaseEnabled
        ? `Switched off. The timer never runs, so no post is composed and no post is published — the blog stays at whatever was last released by hand, however long ago that was. Set MARKETING_RELEASE_ENABLED to arm it for ${hour}:00 UTC.`
        : announced
          ? `Armed for ${hour}:00 UTC, ${cadence}. One post per run at most, taken from the next uncovered topic and idempotent by date, so a restart inside the release hour cannot publish twice.`
          : `Armed for ${hour}:00 UTC, ${cadence}, with no distribution channel configured. Each post is composed, recorded and served on the site, and nobody is told it exists.`,
      env: [
        'MARKETING_RELEASE_ENABLED',
        'MARKETING_RELEASE_HOUR_UTC',
        'MARKETING_RELEASE_DAYS',
        'MARKETING_ANNOUNCE_TO',
        'LINKEDIN_ACCESS_TOKEN',
        'X_ACCESS_TOKEN',
      ],
    },
    {
      key: 'gateway.ratelimit',
      label: 'Shared rate limiter',
      critical: false,
      state: config.rateLimit.redisUrl === '' ? 'NOT_SET' : 'CONFIGURED',
      detail:
        config.rateLimit.redisUrl === ''
          ? 'Buckets and identity lockouts are per-process. Correct for one instance; behind a load balancer with N replicas the configured limit and the failure threshold are enforced N times over, including on the login route.'
          : 'Buckets and identity lockouts live in Redis, so every replica shares one limit and one count of failures per identity. An unreachable store is a denial for the limiter, never a fall-back to the local bucket; the lockout falls back to this process’s own count for that request and says so on the security position.',
      env: ['GATEWAY_RATE_LIMIT_REDIS_URL', 'GATEWAY_RATE_LIMIT_MAX', 'GATEWAY_RATE_LIMIT_WINDOW_SECONDS'],
    },
    {
      key: 'uptime.monitor',
      label: 'External uptime monitor',
      critical: false,
      state: config.ops.heartbeatUrl === '' ? 'NOT_SET' : 'CONFIGURED',
      detail:
        config.ops.heartbeatUrl === ''
          ? 'No heartbeat URL. Every watch rule runs inside this process, so a dead process alerts nobody; nothing outside it is told it is alive.'
          : `A heartbeat is sent every ${config.ops.heartbeatIntervalSeconds}s while the platform can extend the record. A monitor expecting it raises when the process dies, hangs or cannot write the journal.`,
      env: ['OPS_HEARTBEAT_URL', 'OPS_HEARTBEAT_INTERVAL_SECONDS'],
    },
    {
      key: 'backup.offhost',
      label: 'Off-host backup',
      // Critical in the sense that matters: the record is the product, and a
      // copy on the same disk survives a bad deploy and nothing else.
      //
      // Unless the operator has written down that they are running without one.
      // That does not make the risk smaller and nothing here pretends it does —
      // the state stays NOT_SET and the detail says the same sentence it always
      // said. What changes is that a decision somebody made and recorded stops
      // being reported as a decision nobody has made yet, which is the
      // difference between a warning that can be answered and one that is
      // learned and scrolled past, taking the next one with it.
      critical: !(
        (config.objectStore.endpoint === '' || config.objectStore.bucket === '') &&
        config.backup.offhostAccepted.trim() !== ''
      ),
      state:
        config.objectStore.endpoint === '' || config.objectStore.bucket === ''
          ? 'NOT_SET'
          : config.backup.intervalMinutes > 0 && config.ledger.journalPath !== ''
            ? 'CONFIGURED'
            : 'DEGRADED',
      detail:
        config.objectStore.endpoint === '' || config.objectStore.bucket === ''
          ? 'No object store, so the record exists on this host only. The deploy script copies it onto the same disk before each deploy, which survives a bad deploy and not a lost volume.' +
            (config.backup.offhostAccepted.trim() !== ''
              ? ` Accepted, in the operator's own words: "${config.backup.offhostAccepted.trim()}" — recorded rather than silenced, and no copy is made anywhere as a result.`
              : '')
          : config.backup.intervalMinutes <= 0
            ? 'An object store is configured and BACKUP_INTERVAL_MINUTES is 0, so nothing ships the record to it.'
            : config.ledger.journalPath === ''
              ? 'An object store is configured and there is no journal to ship.'
              : `Every journal file and the site media are shipped to the object store as a stamped set every ${config.backup.intervalMinutes} minutes; the newest ${config.backup.keep} sets are kept there. The watch fires when a set is missed.`,
      env: ['BACKUP_INTERVAL_MINUTES', 'BACKUP_KEEP', 'BACKUP_PART_MB', 'BACKUP_PREFIX', 'OBJECT_STORE_ENDPOINT', 'OBJECT_STORE_BUCKET', 'BACKUP_OFFHOST_ACCEPTED'],
    },
    {
      key: 'public.url',
      label: 'Public address',
      critical: true,
      // Two questions, and this used to answer only the first. "Is the value an
      // https origin" is a string check; "does that origin answer, and does the
      // other form of the name answer" is a journey out through DNS, the proxy
      // and the certificate. `checkSelfReach` runs that journey at boot and
      // stores the finding, so reading it here costs nothing and turns a
      // deployment whose front door is half broken from CONFIGURED into what it
      // actually is.
      state: !config.publicBaseUrl.startsWith('https://')
        ? config.publicBaseUrl.startsWith('http://localhost')
          ? 'NOT_SET'
          : 'DEGRADED'
        : reach && !reach.ok
          ? 'DEGRADED'
          : reach?.sibling && !reach.sibling.ok
            ? 'DEGRADED'
            : 'CONFIGURED',
      detail: config.publicBaseUrl.startsWith('https://')
        ? `Links the platform sends — sign-in, invitations, unsubscribe, payment returns — and the webhook endpoints quoted to ` +
          `card and mobile-money providers are all built on ${config.publicBaseUrl}. ` +
          (reach === undefined
            ? 'Being set is not the same as working, and nothing has opened it yet this boot. "Open the public address" on the ' +
              'Operations screen resolves it, opens it and reads back which build answered.'
            : !reach.ok
              ? `${reach.because}${reach.remedy ? ` ${reach.remedy}` : ''}`
              : reach.sibling && !reach.sibling.ok
                ? `The address itself works. ${reach.sibling.because}${reach.sibling.remedy ? ` ${reach.sibling.remedy}` : ''}`
                : `Checked ${reach.checkedAt}: it resolves, terminates TLS and answers as this build` +
                  `${reach.sibling ? `, and ${reach.sibling.host} ${reach.sibling.state === 'DNS_MISSING' ? 'is not published' : 'serves too'}` : ''}.`)
        : config.publicBaseUrl.startsWith('http://localhost')
          ? 'Still the local default, so every link the platform emails points at the machine it is running on.'
          : 'Not https. Signed links, including unsubscribe tokens, would be readable in transit and leaked to every hop a mail client follows.',
      env: ['PUBLIC_BASE_URL'],
    },
    {
      key: 'analytics',
      label: 'Marketing analytics',
      critical: false,
      state: config.analytics.metaPixelId === '' && config.analytics.googleTagId === '' ? 'NOT_SET' : 'CONFIGURED',
      detail:
        config.analytics.metaPixelId === '' && config.analytics.googleTagId === ''
          ? 'No tag is loaded on the public site, so no third party sees a visitor.'
          : 'A tag is loaded on the public site, behind a consent gate: nothing loads until somebody accepts. It is not loaded inside the console — delivery data is never handed to an analytics vendor.',
      env: ['ANALYTICS_META_PIXEL_ID', 'ANALYTICS_GOOGLE_TAG_ID'],
    },
    {
      key: 'analytics.conversions',
      label: 'Conversions API',
      critical: false,
      // Not critical — a deployment reporting no conversions is safe, it is
      // simply spending its advertising budget against a number that is missing
      // its own best events. It is on the list because that failure is silent:
      // the ads keep running, the pixel keeps reporting clicks, and the only
      // symptom is a cost per acquisition that looks worse than the truth.
      state: !conversions.conversionsConfigured()
        ? 'NOT_SET'
        : config.analytics.metaTestEventCode !== ''
          ? 'DEGRADED'
          : 'CONFIGURED',
      detail: !conversions.conversionsConfigured()
        ? 'No token or dataset. The pixel stops at the signup form, so a verified registration — the conversion that ' +
          'matters — is never reported, and every ad reads worse than it performed.'
        : config.analytics.metaTestEventCode !== ''
          ? `Sending to dataset ${conversions.datasetId()} with a test event code set, so every conversion lands in ` +
            'Events Manager’s Test Events tab and none of them counts. Correct while proving the wiring; clear it ' +
            'before the spend starts.'
          : `A verified registration is reported to dataset ${conversions.datasetId()} as CompleteRegistration, with a ` +
            'hashed address and nothing else, and only where that person accepted measurement. The event id is the ' +
            'registration id, so a browser event for the same signup is counted once.',
      // The token is deliberately absent from this list's *values* everywhere,
      // as the module header requires; naming the variable is documentation.
      env: ['ANALYTICS_META_CAPI_TOKEN', 'ANALYTICS_META_DATASET_ID', 'ANALYTICS_META_TEST_EVENT_CODE', 'ANALYTICS_META_GRAPH_VERSION'],
    },
  ];

  return {
    at: now.toISOString(),
    environment: config.env,
    production,
    // The boot warnings, unchanged. They are the same judgements and rewording
    // them here would give the platform two voices on one question.
    warnings: assertProductionSafety(),
    configured: capabilities.filter((c) => c.state === 'CONFIGURED').length,
    degraded: capabilities.filter((c) => c.state === 'DEGRADED').length,
    blocking: capabilities.filter((c) => c.critical && c.state !== 'CONFIGURED').map((c) => c.label),
    capabilities,
    variables: environmentReport(),
  };
}
