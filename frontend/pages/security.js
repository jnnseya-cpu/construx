import { api, session } from '../lib/api.js';
import { can, enrolmentSatisfied, state, tenantGrantableRoles } from '../app.js';
import { command } from '../lib/command.js';
import { badge, date, esc, html, humanise, notice, raw, reading, render, table, time, toast } from '../lib/ui.js';
import { barChart, donutChart, gauge, kpiCard, lineChart, proportionBar, treemap } from '../lib/charts.js';

/**
 * Security — a person's own credentials, and, for an administrator, everybody's.
 *
 * The screen exists because three controls were built and none of them was
 * reachable: a device register nobody could enrol into, passkeys nobody could
 * register, and a risk model that decided when to interrupt somebody without
 * ever showing them why. A control a person cannot see is one they experience
 * as the platform being arbitrary.
 *
 * Two things it does that a settings page usually does not:
 *
 * **It shows the working.** The risk model's weights, bands and every signal
 * counted against this session are published on the page, so "verify again" is
 * a sentence with a reason attached rather than a demand.
 *
 * **It shows the secret exactly once.** Enrolment returns a device secret the
 * server keeps only a digest of. There is no route that could return it a
 * second time, so the screen says so plainly at the moment it is shown rather
 * than letting somebody close the panel and go looking.
 */

/** Which half of the page is open. Module-level, so a re-render keeps the tab. */
let chosenTab = 'mine';

const TONE = { STRONG: 'ok', ADEQUATE: 'warn', WEAK: 'bad' };
const BAND_TONE = { LOW: 'ok', ELEVATED: 'warn', HIGH: 'bad' };

export async function security(root) {
  // The tenancy-wide view is asked for only where the session holds a role that
  // could be granted it. The route is the authority either way — this is not a
  // client-side permission check — but probing it for everybody put a 403 in
  // every non-administrator's console on every load, which is noise that
  // teaches people to ignore the console.
  //
  // Decided from the published matrix rather than a list of role names. The
  // list said ENTERPRISE_ADMIN, PLATFORM_ADMIN and OWNER; the route authorises
  // on ENTERPRISE_STRUCTURE read, which only the first of those holds — so the
  // owner and the operator were each handed two refusals on every visit by a
  // client-side rule that had drifted from the server's. `can()` is the
  // server's own matrix, and cannot drift from it.
  const administers = can('ENTERPRISE_STRUCTURE', 'R');
  const [mine, tenancy, protection, sso, provisioning, clients] = await Promise.all([
    api.get('/v1/me/security'),
    administers ? api.get('/v1/admin/credentials').catch((error) => ({ error })) : Promise.resolve({ error: 'not asked' }),
    administers
      ? api.get('/v1/admin/data-protection').catch((error) => ({ error }))
      : Promise.resolve({ error: 'not asked' }),
    administers ? api.get('/v1/company/identity-providers').catch((error) => ({ error })) : Promise.resolve({ error: 'not asked' }),
    administers ? api.get('/v1/company/provisioning').catch((error) => ({ error })) : Promise.resolve({ error: 'not asked' }),
    administers ? api.get('/v1/company/coordination/client-links').catch((error) => ({ error })) : Promise.resolve({ error: 'not asked' }),
  ]);

  const mayAdminister = !tenancy.error;
  if (!mayAdminister) chosenTab = 'mine';

  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>Security</h1>
          <p>${mine.statement}</p>
        </div>
        <div class="actions">
          ${mayAdminister
            ? html`<button class="btn ${raw(chosenTab === 'mine' ? '' : 'ghost')}" data-tab="mine">My credentials</button>
                <button class="btn ${raw(chosenTab === 'tenancy' ? '' : 'ghost')}" data-tab="tenancy">Across the company</button>
                <button class="btn ${raw(chosenTab === 'protection' ? '' : 'ghost')}" data-tab="protection">Data protection</button>
                ${sso.error ? '' : html`<button class="btn ${raw(chosenTab === 'sso' ? '' : 'ghost')}" data-tab="sso">Company sign-on</button>`}`
            : ''}
        </div>
      </div>

      ${chosenTab === 'mine' ? mineView(mine) : chosenTab === 'protection' ? protectionView(protection) : chosenTab === 'sso' && !sso.error ? html`${ssoView(sso)}${clientLinksView(clients)}${provisioningView(provisioning)}` : tenancyView(tenancy)}
    `,
  );

  const provider = sso.error ? undefined : sso.providers.find((entry) => entry.status === 'ACTIVE');
  const samlForm = () =>
    command({
      title: provider ? `Change ${provider.displayName}` : 'Set up company sign-on with SAML',
      intent: `SAML 2.0. Give your provider this platform’s metadata (${sso.serviceProvider.metadataUrl}) — entity id ${sso.serviceProvider.entityId}, assertion consumer ${sso.serviceProvider.acsUrl} — and have it sign assertions with SHA-256 and send the person’s e-mail. Then paste the provider’s metadata here, or enter its entity id, sign-on address and signing certificate.`,
      method: 'POST',
      path: '/v1/company/identity-providers/saml',
      fields: [
        { name: 'displayName', label: 'Name people will see', required: true, value: provider?.displayName ?? '' },
        { name: 'metadataXml', label: 'The provider’s metadata XML (or leave blank and fill in the three below)', type: 'textarea', required: false },
        { name: 'entityId', label: 'Provider entity id', required: false, value: provider?.protocol === 'SAML' ? provider.issuer : '' },
        { name: 'ssoUrl', label: 'Single sign-on address (HTTP-Redirect)', required: false, value: provider?.saml?.ssoUrl ?? '' },
        { name: 'certificate', label: 'Signing certificate (PEM)', type: 'textarea', required: false, value: provider?.saml?.certificates?.[0] ?? '' },
        { name: 'assertsMfa', label: 'Does the provider always require a second factor?', type: 'select', options: [{ value: 'no', label: 'No — use what each sign-in reports' }, { value: 'yes', label: 'Yes — it always does' }], value: provider?.assertsMfa ? 'yes' : 'no' },
        { name: 'enforce', label: 'Require everybody in the company to use it?', type: 'select', options: [{ value: 'no', label: 'No — codes still work' }, { value: 'yes', label: 'Yes — e-mail the sign-in link instead of a code' }], value: provider?.enforce ? 'yes' : 'no' },
      ],
      transform: (values) => ({
        ...(provider ? { id: provider.id } : {}),
        displayName: values.displayName,
        ...(values.metadataXml ? { metadataXml: values.metadataXml } : { entityId: values.entityId, ssoUrl: values.ssoUrl, certificates: values.certificate ? [values.certificate] : [] }),
        assertsMfa: values.assertsMfa === 'yes',
        enforce: values.enforce === 'yes',
      }),
    }).then((done) => done && security(root));
  root.querySelector('[data-sso-saml]')?.addEventListener('click', samlForm);
  root.querySelector('[data-sso-configure]')?.addEventListener('click', () =>
    provider?.protocol === 'SAML' ? samlForm() : command({
      title: provider ? `Change ${provider.displayName}` : 'Set up company sign-on',
      intent: `OpenID Connect. Register this platform with your provider using the redirect address ${sso.redirectUri}. The provider’s published configuration is checked before anything is saved; a client secret is stored encrypted and never shown again.`,
      method: 'POST',
      path: '/v1/company/identity-providers',
      fields: [
        { name: 'displayName', label: 'Name people will see', required: true, value: provider?.displayName ?? '' },
        { name: 'issuer', label: 'Issuer (exactly as the provider publishes it)', required: true, value: provider?.issuer ?? '' },
        { name: 'clientId', label: 'Client id', required: true, value: provider?.clientId ?? '' },
        { name: 'clientSecret', label: provider?.hasSecret ? 'Client secret (leave blank to keep the one held)' : 'Client secret, if the provider issued one', required: false },
        { name: 'assertsMfa', label: 'Does the provider always require a second factor?', type: 'select', options: [{ value: 'no', label: 'No — use what each sign-in reports' }, { value: 'yes', label: 'Yes — it always does' }], value: provider?.assertsMfa ? 'yes' : 'no' },
        { name: 'enforce', label: 'Require everybody in the company to use it?', type: 'select', options: [{ value: 'no', label: 'No — codes still work' }, { value: 'yes', label: 'Yes — e-mail the sign-in link instead of a code' }], value: provider?.enforce ? 'yes' : 'no' },
      ],
      transform: (values) => ({ ...(provider ? { id: provider.id } : {}), displayName: values.displayName, issuer: values.issuer, clientId: values.clientId, ...(values.clientSecret ? { clientSecret: values.clientSecret } : {}), assertsMfa: values.assertsMfa === 'yes', enforce: values.enforce === 'yes' }),
    }).then((done) => done && security(root)),
  );
  root.querySelectorAll('[data-sso-reset-guest]').forEach((button) =>
    button.addEventListener('click', () =>
      command({ title: 'Reset their company sign-on', intent: 'Their next sign-in through your provider binds afresh — after their account there was replaced.', method: 'POST', path: `/v1/company/people/${button.dataset.ssoResetGuest}/sso-reset`, submitLabel: 'Reset', fields: [] }).then((done) => done && security(root)),
    ),
  );
  root.querySelector('[data-client-link]')?.addEventListener('click', () =>
    command({ title: 'Link to a client', intent: 'Enter the code your client gave you. It links your company to their supplier register entry for you; your people on their projects then sign in through your company’s sign-on.', method: 'POST', path: '/v1/company/coordination/client-links', submitLabel: 'Link', fields: [{ name: 'code', label: 'Code', required: true }] }).then((done) => {
      if (!done) return;
      toast('Linked', `Linked to ${done.hostName}.`, 'ok');
      security(root);
    }),
  );
  root.querySelectorAll('[data-client-unlink]').forEach((button) =>
    button.addEventListener('click', () =>
      command({ title: 'End the link', intent: 'Your people on that client’s projects go back to signing in with a code there. Seats your licence funded are not renewed.', method: 'POST', path: `/v1/company/coordination/links/${button.dataset.clientUnlink}/end`, submitLabel: 'End it', fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }] }).then((done) => done && security(root)),
    ),
  );
  // --- provisioning (SCIM) ---
  const connectProvisioning = () =>
    command({
      title: provisioning.connection ? 'Reconnect provisioning' : 'Connect provisioning',
      intent: `SCIM 2.0. Give your identity provider the base address ${provisioning.baseUrl} and the token shown next — it is shown once. ${provisioning.connection ? 'The current token stops working. ' : ''}People it creates get the roles below, or their groups’ roles where a group is mapped.`,
      method: 'POST',
      path: '/v1/company/provisioning',
      submitLabel: provisioning.connection ? 'Reconnect' : 'Connect',
      fields: [
        { name: 'defaultRoles', label: 'Roles for a person in no mapped group', type: 'multiselect', required: true, options: tenantGrantableRoles().map((role) => ({ value: role, label: humanise(role) })), value: provisioning.connection?.defaultRoles ?? ['VIEWER'] },
        { name: 'groupRoles', label: 'Provider groups that carry roles, one per line: Group name = ROLE, ROLE', type: 'textarea', required: false, value: (provisioning.connection?.groupRoles ?? []).map((entry) => `${entry.group} = ${entry.roles.join(', ')}`).join('\n') },
      ],
      transform: (values) => ({
        defaultRoles: values.defaultRoles,
        groupRoles: String(values.groupRoles ?? '')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const at = line.lastIndexOf('=');
            return { group: line.slice(0, at).trim(), roles: line.slice(at + 1).split(',').map((role) => role.trim().toUpperCase().replace(/\s+/g, '_')).filter(Boolean) };
          }),
      }),
    }).then(async (result) => {
        if (!result) return;
        await reading({ title: 'Provisioning token', intent: 'Paste it into your identity provider as the secret token, with the base address. It is not shown again; only its fingerprint is kept.', content: html`<div class="sub">Base address</div><div class="mono" style="word-break:break-all;margin-bottom:10px">${result.baseUrl}</div><div class="sub">Token</div><div class="mono" style="word-break:break-all;padding:10px;border:1px solid var(--line);border-radius:6px">${result.token}</div>` });
        security(root);
      });
  root.querySelector('[data-scim-connect]')?.addEventListener('click', connectProvisioning);
  root.querySelector('[data-scim-revoke]')?.addEventListener('click', () =>
    command({ title: 'Disconnect provisioning', intent: 'The token stops working. People it created stay as they are; nobody is deactivated by disconnecting.', method: 'POST', path: '/v1/company/provisioning/revoke', submitLabel: 'Disconnect', fields: [] }).then((done) => done && security(root)),
  );
  root.querySelector('[data-sso-disable]')?.addEventListener('click', () =>
    command({ title: `Stop using ${provider.displayName}`, intent: 'People sign in with a one-time code again. The record of who signed in through it stays.', method: 'POST', path: `/v1/company/identity-providers/${provider.id}/disable`, fields: [] }).then((done) => done && security(root)),
  );
  root.querySelector('[data-sso-copy]')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(provider.signInLink);
      toast('Copied', 'Share the sign-in link with your people.', 'ok');
    } catch {
      toast('Sign-in link', provider.signInLink, 'ok');
    }
  });

  for (const button of root.querySelectorAll('[data-tab]')) {
    button.addEventListener('click', () => {
      chosenTab = button.dataset.tab;
      security(root);
    });
  }

  root.querySelector('[data-enrol]')?.addEventListener('click', () =>
    command({
      title: 'Enrol this device',
      intent:
        'Binds this session to this machine. A copy of the token stops working anywhere else, and revoking the device ends every session on it.',
      method: 'POST',
      path: '/v1/me/devices',
      fields: [
        { name: 'label', label: 'What do you call this machine?', required: true, placeholder: 'Site tablet' },
        {
          name: 'platform',
          label: 'Kind',
          type: 'select',
          options: ['BROWSER', 'MOBILE', 'TABLET', 'DESKTOP', 'UNKNOWN'].map((value) => ({ value, label: humanise(value) })),
        },
      ],
    }).then((result) => {
      if (!result) return;
      // Shown once, said plainly. The server holds only a digest of this.
      toast(
        'Device enrolled — copy the secret now',
        `${result.deviceSecret}\n\nThis is the only time it is shown. ${result.howToUse}`,
        'ok',
      );
      security(root);
    }),
  );

  for (const button of root.querySelectorAll('[data-revoke-device]')) {
    button.addEventListener('click', () =>
      command({
        title: `Revoke ${button.dataset.label}`,
        intent: 'Every session on this device stops working on its next request. This cannot be undone; the device would have to be enrolled again.',
        method: 'POST',
        path: `/v1/me/devices/${button.dataset.revokeDevice}/revoke`,
        fields: [{ name: 'reason', label: 'Why?', required: true, placeholder: 'Left on a train' }],
      }).then((done) => done && security(root)),
    );
  }

  for (const button of root.querySelectorAll('[data-revoke-passkey]')) {
    button.addEventListener('click', () =>
      command({
        title: `Revoke ${button.dataset.label}`,
        intent: 'This passkey stops signing in. The authenticator keeps its copy; the platform stops accepting it.',
        method: 'POST',
        path: `/v1/me/passkeys/${button.dataset.revokePasskey}/revoke`,
        fields: [],
      }).then((done) => done && security(root)),
    );
  }

  root.querySelector('[data-passkey]')?.addEventListener('click', () => addPasskey(root));

  root.querySelector('[data-authenticator-enrol]')?.addEventListener('click', () => enrolAuthenticator(root));

  root.querySelector('[data-authenticator-codes]')?.addEventListener('click', async () => {
    const result = await command({
      title: 'New recovery codes',
      intent: 'Replaces every unused recovery code with a fresh set, shown once. Needs the current code from your app.',
      path: '/v1/me/authenticator/recovery-codes',
      submitLabel: 'Generate',
      fields: [{ name: 'code', label: 'Code from the app', placeholder: '123456' }],
    });
    if (result) showRecoveryCodes(root, result.recoveryCodes, 'New codes. Every earlier code has stopped working.');
  });

  root.querySelector('[data-authenticator-revoke]')?.addEventListener('click', async () => {
    const result = await command({
      title: 'Remove the authenticator app',
      intent:
        'Sign-in goes back to the emailed code alone. Refused while your organisation requires a second factor. Needs the current code from your app.',
      path: '/v1/me/authenticator/revoke',
      submitLabel: 'Remove',
      fields: [{ name: 'code', label: 'Code from the app', placeholder: '123456' }],
    });
    if (result) {
      toast('Authenticator removed', 'Signing in is back to the emailed code alone.', 'warn');
      security(root);
    }
  });
}

// --- The authenticator app -----------------------------------------------------

/**
 * Two-factor authentication with an authenticator app.
 *
 * The emailed code proves the person holds the mailbox; the app proves they
 * hold a device with a secret shared once at enrolment. Enrolment is two steps
 * — the secret is shown, then a code from the app confirms it — and the
 * recovery codes are shown exactly once at the end. Where the organisation
 * requires a second factor, this card is the one thing a new session can do.
 */
function authenticatorCard(mine) {
  const enrolled = mine.authenticator;
  const required = mine.secondFactor?.required;
  const satisfied = mine.secondFactor?.satisfied;
  return html`
    <div class="card" style="margin-bottom:14px" data-authenticator>
      <h2>Authenticator app ${enrolled ? badge('ENROLLED', 'ok') : badge('NOT SET UP', required ? 'bad' : 'warn')}</h2>
      ${
        required && !enrolled
          ? notice(
              'Your organisation requires a second factor. Until an authenticator app is enrolled, this session can do nothing else. It takes about a minute.',
              'bad',
            )
          : ''
      }
      ${
        required && enrolled && satisfied === false
          ? notice('Enrolled. Sign out and back in to continue — the new session will ask for the app’s code.', 'warn')
          : ''
      }
      <p class="muted">
        Two-factor authentication: after the emailed code, sign-in asks for the six-digit code from an authenticator app
        on your phone — Google Authenticator, Microsoft Authenticator, 1Password, Authy or any other. A code works once and
        for thirty seconds. Recovery codes get you in if the phone is lost.
      </p>
      ${
        enrolled
          ? html`${table({
              headers: ['Name', 'Enrolled', 'Last used', 'Recovery codes left', 'Secret at rest'],
              rows: [
                [
                  enrolled.label,
                  date(enrolled.enrolledAt),
                  enrolled.lastUsedAt ? date(enrolled.lastUsedAt) : '—',
                  html`${badge(String(enrolled.recoveryCodesLeft), enrolled.recoveryCodesLeft <= 2 ? 'bad' : 'ok')}`,
                  enrolled.secretProtected ? badge('ENCRYPTED', 'ok') : badge('PLAIN — no evidence master key on this deployment', 'warn'),
                ],
              ],
            })}
            <div class="actions" style="margin-top:13px">
              <button class="btn quiet" data-authenticator-codes>New recovery codes</button>
              <button class="btn quiet danger" data-authenticator-revoke>Remove the authenticator</button>
            </div>`
          : html`<div class="actions" style="margin-top:13px"><button class="btn" data-authenticator-enrol>Set up an authenticator app</button></div>`
      }
    </div>`;
}

/**
 * Enrolment: show the secret, take the code, show the recovery codes once.
 * Kept as one panel rather than three toasts, because a secret and ten
 * recovery codes are things to copy carefully, not read as they fade.
 */
async function enrolAuthenticator(root) {
  let started;
  try {
    started = await api.post('/v1/me/authenticator/begin', {});
  } catch (error) {
    toast('Could not start', error.message, 'err');
    return;
  }
  const host = root.querySelector('[data-authenticator]');
  render(
    host,
    html`
      <h2>Set up an authenticator app</h2>
      <p class="muted">
        1. Open your authenticator app and add an account. Scan is not offered here; choose <b>enter a key manually</b>
        and type the key below, or open the link on the phone that has the app.
      </p>
      <div class="notice warn">
        <div><b>Key — copy it into the app now.</b><br>
          <code style="user-select:all;word-break:break-all;font-size:16px;letter-spacing:.12em">${started.secret.match(/.{1,4}/g).join(' ')}</code><br>
          <span class="small">Time-based, SHA-1, 6 digits, 30 seconds — the defaults every app uses. Account: your email. Issuer: your organisation’s name.</span><br>
          <a href="${started.uri}" class="small">Open in an authenticator app on this device</a>
        </div>
      </div>
      <p class="muted" style="margin-top:12px">2. Enter the six-digit code the app now shows, to prove it holds the key. This expires at ${date(started.expiresAt)}.</p>
      <form id="confirm-authenticator" style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap">
        <div class="field" style="margin:0"><label for="totp">Code from the app</label>
          <input id="totp" name="code" inputmode="numeric" autocomplete="one-time-code" placeholder="123456" required style="width:160px"></div>
        <button class="btn" type="submit">Confirm and enrol</button>
        <button class="btn quiet" type="button" data-authenticator-cancel>Cancel</button>
      </form>
      <div id="authenticator-error"></div>
    `,
  );
  host.querySelector('[data-authenticator-cancel]')?.addEventListener('click', () => security(root));
  host.querySelector('#confirm-authenticator')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const code = host.querySelector('#totp').value.trim();
    try {
      const result = await api.post('/v1/me/authenticator/confirm', { enrolmentId: started.enrolmentId, code });
      // The session that owed a second factor now holds one: the platform
      // minted fresh tokens saying so, and they replace the ones in hand.
      if (result.accessToken) {
        session.set({ ...session.get(), accessToken: result.accessToken, refreshToken: result.refreshToken });
        state.session = session.get();
        // A session that was held to this one act is no longer held to it, so
        // the rest of the console opens again.
        enrolmentSatisfied();
      }
      showRecoveryCodes(root, result.recoveryCodes, 'Enrolled. These are your recovery codes — the only time they are shown.');
    } catch (error) {
      render(host.querySelector('#authenticator-error'), html`<div class="notice err" style="margin-top:10px">${error.message}</div>`);
    }
  });
}

function showRecoveryCodes(root, codes, heading) {
  const host = root.querySelector('[data-authenticator]');
  render(
    host,
    html`
      <h2>Recovery codes ${badge('SHOWN ONCE', 'warn')}</h2>
      <p class="muted">${heading} Each works once, in place of the app’s code, when the phone is lost. Keep them where you keep passwords, not in your inbox.</p>
      <div class="notice warn"><div>
        <code style="user-select:all;display:block;font-size:15px;line-height:1.9;letter-spacing:.06em">${codes.join('\n')}</code>
      </div></div>
      <div class="actions" style="margin-top:13px"><button class="btn" data-authenticator-done>I have saved these</button></div>
    `,
  );
  host.querySelector('[data-authenticator-done]')?.addEventListener('click', () => security(root));
}

// --- A person's own posture --------------------------------------------------

function mineView(mine) {
  const active = mine.devices.filter((device) => device.status === 'ACTIVE');
  const assessment = mine.session;

  return html`
    <div class="grid g4" style="margin-bottom:14px">
      ${kpiCard({
        label: 'Account strength',
        value: mine.standing,
        sub: mine.advice.length === 0 ? 'Nothing outstanding' : `${mine.advice.length} thing${mine.advice.length === 1 ? '' : 's'} would improve it`,
        tone: TONE[mine.standing] === 'ok' ? 'good' : TONE[mine.standing],
      })}
      ${kpiCard({
        label: 'Passkeys',
        value: String(mine.passkeys.length),
        sub: mine.passkeys.length === 0 ? 'Protected by an emailed code alone' : 'Cannot be phished or read out',
        tone: mine.passkeys.length > 0 ? 'good' : 'warn',
      })}
      ${kpiCard({
        label: 'Enrolled devices',
        value: String(active.length),
        sub: `${mine.devices.length - active.length} revoked`,
        tone: active.length > 0 ? 'good' : 'warn',
        spark: mine.activity.map((day) => day.sightings),
      })}
      ${gauge({
        value: assessment.score,
        max: 100,
        target: mine.model.bands.HIGH,
        title: 'This session’s risk',
        label: `${assessment.band} · verify again at ${mine.model.bands.HIGH}`,
        format: (value) => String(Math.round(value)),
        tone: BAND_TONE[assessment.band],
      })}
    </div>

    <div class="card" style="margin-bottom:14px">
      <h2>This session ${badge(assessment.band, BAND_TONE[assessment.band])}${assessment.steppedUp ? badge('VERIFIED AGAIN', 'ok') : ''}</h2>
      ${notice(assessment.statement, BAND_TONE[assessment.band] === 'ok' ? 'info' : BAND_TONE[assessment.band])}
      ${
        assessment.signals.length === 0
          ? html`<p class="muted" style="margin-top:12px">Nothing was counted against this session.</p>`
          : html`<div style="margin-top:13px">
              ${barChart({
                data: assessment.signals.map((signal) => ({ label: humanSignal(signal.signal), value: signal.points })),
                horizontal: true,
                title: 'What was counted against this session',
                format: (value) => `${value} pts`,
              })}
              ${table({
                headers: ['Signal', 'Points', 'Why'],
                rows: assessment.signals.map((signal) => [humanSignal(signal.signal), String(signal.points), signal.because]),
                align: ['', 'num', ''],
              })}
            </div>`
      }
      <p class="chart-foot">
        A step-up is a fresh verification, not a lock: it holds for ${mine.model.windowMinutes} minutes and nobody has to
        clear it for you. Bands begin at ${mine.model.bands.ELEVATED} and ${mine.model.bands.HIGH}, and no single signal
        reaches the second on its own.
      </p>
    </div>

    ${
      mine.advice.length > 0
        ? html`<div class="card" style="margin-bottom:14px">
            <h2>What would make this stronger</h2>
            ${table({
              headers: ['Do this', 'Because'],
              rows: mine.advice.map((entry) => [html`<b>${entry.action}</b>`, entry.because]),
            })}
          </div>`
        : ''
    }

    ${authenticatorCard(mine)}

    <div class="chart-row wide" style="margin-bottom:14px">
      <div class="card">
        <h2>Passkeys</h2>
        <p class="muted">
          A passkey is held by this machine and signs a challenge this server issued. It cannot be read out over the
          phone, and it will not sign on a lookalike domain — the origin is part of what gets signed.
        </p>
        ${table({
          headers: ['Name', 'Kind', 'Added', 'Last used', ''],
          empty: 'No passkeys yet',
          emptyDetail: 'A passkey is added from this machine, and takes about ten seconds.',
          rows: mine.passkeys.map((passkey) => [
            passkey.label,
            html`${badge(passkey.algorithm, 'info')}${passkey.userVerified ? badge('BIOMETRIC', 'ok') : ''}`,
            date(passkey.createdAt),
            passkey.lastUsedAt ? date(passkey.lastUsedAt) : '—',
            html`<button class="btn ghost sm" data-revoke-passkey="${passkey.id}" data-label="${passkey.label}">Revoke</button>`,
          ]),
        })}
        <div class="actions" style="margin-top:13px"><button class="btn" data-passkey>Add a passkey</button></div>
      </div>

      <div class="card">
        <h2>Devices</h2>
        <p class="muted">
          A bound session carries a proof computed from a secret that never travels in the same header the token does, so
          a token on its own is not enough. Revoking a device ends every session on it.
        </p>
        ${
          mine.byPlatform.length > 0
            ? donutChart({ data: mine.byPlatform, title: 'Enrolled devices by kind', format: (value) => String(value) })
            : ''
        }
        ${table({
          headers: ['Device', 'Kind', 'Enrolled', 'Last seen', 'Networks', ''],
          empty: 'No devices enrolled',
          emptyDetail: 'Until one is, a copy of this session’s token works from anywhere.',
          rows: mine.devices.map((device) => [
            html`${device.label}${device.status === 'REVOKED' ? badge('REVOKED', 'bad') : ''}`,
            device.platform,
            date(device.enrolledAt),
            device.lastSeenAt ? time(device.lastSeenAt) : html`<span class="muted">never used</span>`,
            String(device.networks.length),
            device.status === 'ACTIVE'
              ? html`<button class="btn ghost sm" data-revoke-device="${device.id}" data-label="${device.label}">Revoke</button>`
              : html`<span class="muted">${device.revokedReason ?? ''}</span>`,
          ]),
        })}
        <div class="actions" style="margin-top:13px"><button class="btn" data-enrol>Enrol this device</button></div>
      </div>
    </div>

    <div class="card">
      <h2>The risk model, in full</h2>
      <p class="muted">
        Published rather than described. A rule a person can only learn by tripping over it is a rule they experience as
        the platform being arbitrary — and every one of these is arithmetic over records this platform already holds, so
        the same facts always produce the same answer.
      </p>
      ${barChart({
        data: mine.model.signals.map((signal) => ({ label: humanSignal(signal.signal), value: signal.points })),
        horizontal: true,
        title: 'Every signal and what it is worth',
        format: (value) => `${value} pts`,
      })}
      ${table({
        headers: ['Signal', 'Points', 'What it means'],
        rows: mine.model.signals.map((signal) => [humanSignal(signal.signal), String(signal.points), signal.meaning]),
        align: ['', 'num', ''],
      })}
    </div>
  `;
}

const SIGNAL_NAMES = {
  UNBOUND_SESSION: 'Session not bound to a device',
  UNKNOWN_NETWORK: 'New network for this device',
  RECENT_FAILURES: 'Recent failed verifications',
  STALE_AUTHENTICATION: 'Sign-in is getting old',
  DEVICE_FIRST_USE: 'Device never used before',
  HIGH_VALUE: 'Commits real money',
  IRREVERSIBLE: 'Cannot be undone',
  GOVERNANCE: 'Changes who may do what',
  MACHINE_CREDENTIAL: 'An API key is acting',
};

const humanSignal = (signal) => SIGNAL_NAMES[signal] ?? signal;

// --- The tenancy's posture ---------------------------------------------------

function ssoView(sso) {
  const provider = sso.providers.find((entry) => entry.status === 'ACTIVE');
  return html`<div class="card">
    <h2>Company sign-on</h2>
    <p class="sub">People sign in through your own identity provider — OpenID Connect (with PKCE) or SAML 2.0 (signed assertions). Only people who already have an account here can sign in that way — a successful sign-in never creates access. Each person is bound to their identity at the provider the first time; if that identity is replaced, an administrator resets the binding from the person’s record.</p>
    ${provider
      ? html`<table class="table"><tbody>
          <tr><th>Provider</th><td>${provider.displayName} ${badge(provider.enforce ? 'Required' : 'Offered', provider.enforce ? 'ok' : 'neutral')}</td></tr>
          <tr><th>Protocol</th><td>${provider.protocol === 'SAML' ? 'SAML 2.0' : 'OpenID Connect'}</td></tr>
          ${provider.protocol === 'SAML'
            ? html`<tr><th>Provider entity id</th><td class="mono">${provider.issuer}</td></tr>
                <tr><th>Sign-on address</th><td class="mono">${provider.saml.ssoUrl}</td></tr>
                <tr><th>Signing certificates</th><td>${provider.saml.certificates.length}</td></tr>
                <tr><th>This platform’s entity id</th><td class="mono">${provider.serviceProvider.entityId}</td></tr>
                <tr><th>Assertion consumer</th><td class="mono">${provider.serviceProvider.acsUrl}</td></tr>`
            : html`<tr><th>Issuer</th><td class="mono">${provider.issuer}</td></tr>
                <tr><th>Client id</th><td class="mono">${provider.clientId}</td></tr>
                <tr><th>Client secret</th><td>${provider.hasSecret ? 'Held, encrypted' : 'None (public client)'}</td></tr>`}
          <tr><th>Second factor</th><td>${provider.assertsMfa ? 'The provider always requires one' : 'Taken from each sign-in'}</td></tr>
          <tr><th>Sign-in link</th><td class="mono">${provider.signInLink}</td></tr>
          ${provider.protocol === 'SAML' ? '' : html`<tr><th>Redirect address</th><td class="mono">${provider.redirectUri}</td></tr>`}
        </tbody></table>
        <div class="actions" style="margin-top:10px"><button class="btn" data-sso-copy>Copy the sign-in link</button><button class="btn quiet" data-sso-configure>Change</button><button class="btn quiet" data-sso-disable>Stop using it</button></div>`
      : html`${notice('No identity provider is set up. People sign in with a one-time code.', 'info')}<div class="actions" style="margin-top:10px"><button class="btn" data-sso-configure>Set up with OpenID Connect</button><button class="btn quiet" data-sso-saml>Set up with SAML</button></div>`}
    ${provider && (sso.guests ?? []).length
      ? html`<h3 style="margin-top:16px">Your people on clients’ projects</h3>
          <p class="sub">Where a client has linked your company to its supplier register, your people on its projects sign in here too, through your provider, to their seat on the client’s project.</p>
          ${table({
            headers: ['Person', 'Client', 'Bound', ''],
            rows: sso.guests.map((guest) => [html`${guest.name}<div class="sub">${guest.email}</div>`, guest.host, date(guest.boundAt), html`<button class="btn quiet sm" data-sso-reset-guest="${guest.userId}">Reset</button>`]),
          })}`
      : ''}
  </div>`;
}

function clientLinksView(clients) {
  if (clients.error) return '';
  return html`<div class="card" style="margin-top:14px">
    <h2>Clients linked to your company</h2>
    <p class="sub">Where your company works for another company on the platform, it can link you to its supplier register entry for you. Through an active link, your people on that client’s projects sign in with your own company sign-on.</p>
    ${table({
      headers: ['Client', 'Since', 'State', ''],
      rows: clients.links.map((entry) => [entry.hostName, date(entry.linkedAt), html`${badge(entry.status === 'ACTIVE' ? 'Active' : 'Ended', entry.status === 'ACTIVE' ? 'ok' : 'neutral')}${entry.endReason ? html`<div class="sub">${entry.endReason}</div>` : ''}`, entry.status === 'ACTIVE' ? html`<button class="btn quiet sm" data-client-unlink="${entry.id}">End</button>` : '']),
      empty: 'No client has linked to your company',
      emptyDetail: 'A client offers a one-time code; enter it here.',
    })}
    <div class="actions" style="margin-top:10px"><button class="btn quiet" data-client-link>Link to a client</button></div>
  </div>`;
}

function provisioningView(provisioning) {
  if (provisioning.error) return '';
  const connection = provisioning.connection;
  return html`<div class="card" style="margin-top:14px">
    <h2>Provisioning from your identity provider</h2>
    <p class="sub">Your provider creates, renames, deactivates and reactivates people here over SCIM 2.0, and its groups can carry roles. It works under the same rules as this screen: the seat limit, no operator role, never a guest from another organisation, never the last administrator. Removing a person deactivates them; erasure stays your decision.</p>
    ${connection
      ? html`<table class="table"><tbody>
          <tr><th>Status</th><td>${badge('Connected', 'ok')} since ${date(connection.createdAt)}</td></tr>
          <tr><th>Base address</th><td class="mono">${provisioning.baseUrl}</td></tr>
          <tr><th>People it manages</th><td>${provisioning.managed}</td></tr>
          <tr><th>Roles by default</th><td>${connection.defaultRoles.map(humanise).join(', ')}</td></tr>
          <tr><th>Groups</th><td>${provisioning.groups.length ? provisioning.groups.map((group) => html`<div>${group.displayName} · ${group.members} member${group.members === 1 ? '' : 's'}${group.mappedTo ? html` → ${group.mappedTo.map(humanise).join(', ')}` : html` <span class="sub">(no roles)</span>`}</div>`) : html`<span class="sub">None pushed yet</span>`}${connection.groupRoles.filter((entry) => !provisioning.groups.some((group) => group.displayName.toLowerCase() === entry.group.toLowerCase())).map((entry) => html`<div class="sub">${entry.group} → ${entry.roles.map(humanise).join(', ')} (not pushed yet)</div>`)}</td></tr>
        </tbody></table>
        <div class="actions" style="margin-top:10px"><button class="btn quiet" data-scim-connect>Reconnect (new token)</button><button class="btn quiet" data-scim-revoke>Disconnect</button></div>`
      : html`${notice('Not connected. People are added here by hand.', 'info')}<div class="actions" style="margin-top:10px"><button class="btn" data-scim-connect>Connect provisioning</button></div>`}
  </div>`;
}

function tenancyView(tenancy) {
  const { adoption } = tenancy;
  const covered = adoption.people - adoption.withNeither;

  return html`
    <div class="grid g4" style="margin-bottom:14px">
      ${kpiCard({
        label: 'People with a passkey',
        value: `${adoption.withPasskey} of ${adoption.people}`,
        sub: 'Cannot be phished',
        tone: adoption.withPasskey === adoption.people ? 'good' : 'warn',
      })}
      ${kpiCard({
        label: 'People with a device',
        value: `${adoption.withDevice} of ${adoption.people}`,
        sub: 'Sessions that stop working if copied',
        tone: adoption.withDevice === adoption.people ? 'good' : 'warn',
      })}
      ${kpiCard({
        label: 'Code alone',
        value: String(adoption.withNeither),
        sub: 'Protected by an emailed one-time code and nothing else',
        tone: adoption.withNeither === 0 ? 'good' : 'bad',
      })}
      ${gauge({
        value: adoption.people === 0 ? 0 : Math.round((covered / adoption.people) * 100),
        target: 100,
        title: 'Coverage',
        label: `${covered} of ${adoption.people} hold something stronger than a code`,
      })}
    </div>

    <div class="card" style="margin-bottom:14px">
      <h2>Where this tenancy stands</h2>
      ${notice(tenancy.summary, adoption.withNeither === 0 ? 'ok' : 'warn')}
      ${proportionBar({
        parts: [
          { label: 'Passkey and device', value: Math.min(adoption.withPasskey, adoption.withDevice), tone: 'ok' },
          { label: 'One or the other', value: Math.abs(adoption.withPasskey - adoption.withDevice), tone: 'warn' },
          { label: 'Code alone', value: adoption.withNeither, tone: 'bad' },
        ],
        format: (value) => `${value} people`,
      })}
      ${
        tenancy.bindingRequired
          ? ''
          : html`<p class="chart-foot">
              Device binding is not required on this deployment, so a session with no device is scored rather than
              refused. Requiring it signs out everybody who has not enrolled, which is why it is a switch and not a
              default.
            </p>`
      }
    </div>

    <div class="chart-row wide" style="margin-bottom:14px">
      <div class="card">
        <h2>Roll-out</h2>
        ${lineChart({
          data: tenancy.enrolment,
          series: [
            { key: 'devices', label: 'Devices enrolled' },
            { key: 'passkeys', label: 'Passkeys added' },
          ],
          title: 'Enrolments over the last thirty days',
          format: (value) => String(value),
          empty: 'Nothing has been enrolled in the last thirty days',
        })}
      </div>
      <div class="card">
        <h2>When devices were last used</h2>
        ${barChart({
          data: tenancy.freshness,
          title: 'Devices by last use',
          format: (value) => String(value),
          empty: 'No devices enrolled yet',
          footnote:
            'Buckets rather than an average. "Average 41 days since last use" hides the twelve machines nobody has touched since March.',
        })}
      </div>
    </div>

    <div class="chart-row wide" style="margin-bottom:14px">
      <div class="card">
        <h2>Devices by kind</h2>
        ${treemap({
          items: tenancy.byPlatform,
          title: 'Enrolled devices by kind',
          format: (value) => String(value),
          empty: 'No devices enrolled yet',
        })}
      </div>
      <div class="card">
        <h2>Revoked</h2>
        <p class="muted">Every session on these ended the moment they were revoked. Kept, because why a device was revoked is the useful part.</p>
        ${table({
          headers: ['Device', 'Revoked', 'Why'],
          empty: 'Nothing has been revoked',
        emptyDetail: 'Every device enrolled on this tenancy is still live.',
          rows: tenancy.revoked.map((device) => [device.label, date(device.revokedAt), device.revokedReason ?? '—']),
        })}
      </div>
    </div>

    <div class="card">
      <h2>Everybody’s credentials</h2>
      ${table({
        headers: ['Device', 'Kind', 'Enrolled', 'Last seen', 'Status'],
        empty: 'Nobody has enrolled a device yet',
        emptyDetail: 'Every session on this tenancy is currently unbound, and is scored accordingly.',
        rows: tenancy.devices.map((device) => [
          device.label,
          device.platform,
          date(device.enrolledAt),
          device.lastSeenAt ? date(device.lastSeenAt) : html`<span class="muted">never used</span>`,
          badge(device.status, device.status === 'ACTIVE' ? 'ok' : 'bad'),
        ]),
      })}
    </div>
  `;
}

// --- The WebAuthn ceremony ---------------------------------------------------

/**
 * Register a passkey, in the browser.
 *
 * The one piece of this platform that has to touch a browser API the server
 * cannot stand in for. It is written defensively for a reason: `navigator
 * .credentials` is absent on http origins other than localhost, absent in some
 * embedded browsers, and rejects for half a dozen reasons that all arrive as the
 * same exception. Every one of those needs a sentence, because "registration
 * failed" on a security feature is how people conclude the feature is broken and
 * stop trying.
 */
async function addPasskey(root) {
  if (!passkeysSupported()) {
    toast(
      'This browser cannot hold a passkey',
      'Passkeys need a secure origin (https, or localhost) and a browser with WebAuthn. Everything else on this page still works.',
      'warn',
    );
    return;
  }

  const label = window.prompt('What do you call this key? ("MacBook Touch ID", "YubiKey on my keyring")');
  if (!label) return;

  try {
    if (!(await registerPasskey(label))) {
      toast('Nothing was registered', 'The browser returned no credential. Nothing has changed.', 'warn');
      return;
    }
    toast('Passkey added', `"${label}" can now sign you in without a code.`, 'ok');
    security(root);
  } catch (error) {
    toast('Passkey not added', passkeyRefusal(error), 'bad');
  }
}

/** Whether this browser, on this origin, can hold a passkey at all. */
export const passkeysSupported = () => Boolean(window.PublicKeyCredential && navigator.credentials?.create && navigator.credentials?.get);

/**
 * Register a passkey on this account from this device. Resolves the stored
 * passkey, or null where the browser returned no credential.
 */
export async function registerPasskey(label) {
  const options = await api.post('/v1/me/passkeys/register/begin', {});
  const credential = await navigator.credentials.create({
    publicKey: {
      ...options,
      challenge: fromBase64Url(options.challenge),
      user: { ...options.user, id: fromBase64Url(options.user.id) },
      excludeCredentials: options.excludeCredentials.map((entry) => ({ ...entry, id: fromBase64Url(entry.id) })),
    },
  });
  if (!credential) return null;
  const stored = await api.post('/v1/me/passkeys/register/complete', {
    label,
    credentialId: toBase64Url(credential.rawId),
    clientDataJSON: toBase64Url(credential.response.clientDataJSON),
    attestationObject: toBase64Url(credential.response.attestationObject),
  });
  return stored.passkey;
}

/**
 * The browser's own refusals, named. `NotAllowedError` is what both a
 * cancellation and a timeout produce, and telling somebody their key failed
 * when they simply pressed Escape is how a feature gets a reputation.
 */
export function passkeyRefusal(error) {
  return error?.name === 'NotAllowedError'
    ? 'The request was cancelled or timed out. Nothing has changed.'
    : error?.name === 'InvalidStateError'
      ? 'This authenticator already holds a passkey for this account.'
      : error?.name === 'SecurityError'
        ? 'The browser refused because this page is not on a secure origin it recognises.'
        : (error?.problem?.detail ?? error?.message ?? 'The browser refused the request.');
}

export const fromBase64Url = (value) =>
  Uint8Array.from(atob(String(value).replace(/-/g, '+').replace(/_/g, '/')), (character) => character.charCodeAt(0));

export const toBase64Url = (buffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const _internals = { humanSignal, fromBase64Url, toBase64Url };

/**
 * What protects customer data at rest and in flight.
 *
 * This is the screen an enterprise admin opens with a client's security
 * questionnaire beside them, so it is written to be read out rather than
 * interpreted: what is protected, what is explicitly not, and what an operator
 * still has to do about it.
 *
 * Two decisions shape it.
 *
 * **The non-claims are as prominent as the claims.** "Encrypted at rest: yes"
 * is the answer every product gives and tells a security team nothing. What
 * this control does *not* do — protect a live process, survive a stolen master
 * key, hide file sizes — sits in the same card at the same weight, because a
 * customer who discovers a limit later treats every other claim as suspect.
 *
 * **Nothing is inferred.** The transport section reports what this process can
 * actually see and names what it cannot. A page that printed "TLS: enabled"
 * from a certificate path in a variable would be worse than one that said
 * nothing, because somebody would believe it.
 */
function protectionView(protection) {
  if (protection.error) {
    return notice(
      'This part of the page needs enterprise administrator access, which this identity does not hold.',
      'warn',
    );
  }

  const rest = protection.atRest;
  const flight = protection.inFlight;
  const findings = flight.findings ?? [];
  const severityTone = { CRITICAL: 'bad', WARNING: 'warn', NOTE: 'info' };

  // Severity counts, so the shape of the transport position reads before any of
  // it is read word by word.
  const counts = ['CRITICAL', 'WARNING', 'NOTE'].map((severity) => ({
    label: severity,
    value: findings.filter((finding) => finding.severity === severity).length,
  }));

  return html`
    <div class="chart-row">
      ${kpiCard({
        label: 'Overall standing',
        value: protection.standing,
        sub: protection.standing === 'ADEQUATE' ? 'Both legs in place' : 'A leg is missing or failing',
        tone: protection.standing === 'ADEQUATE' ? 'ok' : 'bad',
      })}
      ${kpiCard({
        label: 'Evidence at rest',
        value: rest.enabled ? rest.cipher : 'Not encrypted',
        sub: rest.enabled ? `Key version ${rest.keyVersion}, from ${rest.keySource.toLowerCase()}` : 'No master key configured',
        tone: rest.enabled ? 'ok' : 'bad',
      })}
      ${gauge({
        label: 'Transport findings',
        value: findings.filter((finding) => finding.severity === 'CRITICAL').length,
        max: Math.max(3, findings.length),
        target: 0,
        footnote: flight.summary,
      })}
    </div>

    <section class="card">
      <h2>Evidence at rest</h2>
      <p class="muted">${rest.enabled
        ? 'Every file written to the evidence store is encrypted before it reaches the disk or the bucket.'
        : 'Evidence is written in clear. A stolen volume is a readable archive.'}</p>

      <h3>What this protects against</h3>
      ${rest.protects.length
        ? html`<ul>${raw(rest.protects.map((claim) => `<li>${escapeText(claim)}</li>`).join(''))}</ul>`
        : notice('Nothing, while no master key is configured.', 'bad')}

      <h3>What it does not</h3>
      <ul>${raw(rest.doesNotProtect.map((limit) => `<li>${escapeText(limit)}</li>`).join(''))}</ul>

      ${rest.actions.length
        ? html`${rest.actions.map((action) => notice(action, 'bad'))}`
        : ''}
    </section>

    <section class="card">
      <h2>In flight</h2>
      <p class="muted">${flight.summary}</p>

      ${barChart({
        title: 'Findings by severity',
        data: counts,
      })}

      ${table({
        headers: ['Severity', 'Finding', 'Why it matters', 'What to do'],
        rows: findings.map((finding) => [
          badge(finding.severity, severityTone[finding.severity] ?? 'info'),
          finding.finding,
          finding.because,
          finding.action,
        ]),
        empty: 'Nothing outstanding on transport.',
        emptyDetail: 'The public address is https, HSTS is sent, cookies are Secure and TLS termination is declared.',
      })}

      <h3>What this platform cannot see from inside itself</h3>
      <ul>${raw(flight.notVisibleFromHere.map((limit) => `<li>${escapeText(limit)}</li>`).join(''))}</ul>
    </section>

    <section class="card">
      <h2>Documents that have left the platform</h2>
      <p class="muted">
        Every exported document carries a verification code. Anyone holding the document — a client's solicitor, an
        adjudicator, an insurer — can check it at
        <code>${protection.exportVerification.page}</code> without an account.
      </p>

      <h3>What a check establishes</h3>
      <ul>${raw(protection.exportVerification.proves.map((claim) => `<li>${escapeText(claim)}</li>`).join(''))}</ul>

      <h3>What it does not</h3>
      <ul>${raw(protection.exportVerification.doesNotProve.map((limit) => `<li>${escapeText(limit)}</li>`).join(''))}</ul>
    </section>
  `;
}

/** Text into an HTML-safe string, for the list items built as raw markup. */
/*
 * The console's one escaper.
 *
 * This was a private copy handling `&`, `<`, `>` and `"` but not the
 * apostrophe. Safe where it is used — every attribute here is double-quoted —
 * and one single-quoted attribute away from not being. A launch audit found a
 * fourth copy in `copilot.js` that handled neither quote, so the pattern is
 * the finding rather than any one instance.
 */
const escapeText = esc;
