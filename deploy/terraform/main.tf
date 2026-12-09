# The off-host copy of the record, as code.
#
# Everything else this deployment needs is on the host and is stood up by
# deploy/provision.sh. The one thing that cannot be on the host — by design —
# is the place the record is copied to when the host is lost. deploy/env-check.sh
# lists it as a critical item until it exists, and docs/RUNBOOK.md "Turning the
# off-host backup on" describes making it by hand. This makes it the same way
# every time, on AWS S3:
#
#   - private: every public-access switch on, ACLs disabled, and a bucket
#     policy that refuses any request not made over TLS;
#   - versioned, so a deleted or overwritten object — the platform's own
#     rotation, a mistake, or a stolen key — is recoverable for
#     `noncurrent_version_days` before it is gone;
#   - encrypted at rest;
#   - one access key, scoped to this bucket and to exactly the five operations
#     backend/src/store/s3.ts performs: put, get (and head, which S3 authorises
#     as get), delete, and list. Delete is not optional: the rotation prunes
#     sets beyond BACKUP_KEEP (see the runbook).
#
# The outputs are the six OBJECT_STORE_* lines to append to the host's .env;
# then run deploy/object-store-check.sh before anything depends on them.
#
# Cloudflare R2 and Backblaze B2 stay the hand-made path in the runbook: their
# providers are not HashiCorp's, and an S3 resource pointed at another vendor's
# endpoint half-works in ways that fail on apply rather than on plan.
#
# The state holds the access key's secret. Keep it where the host's .env is
# kept — never in this repository (.gitignore refuses it).

locals {
  bucket_arn = "arn:aws:s3:::${var.bucket_name}"

  # The operations the platform performs, and nothing else. Kept in step with
  # backend/src/store/s3.ts by tests/terraform.test.ts.
  object_actions = ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"]
  bucket_actions = ["s3:ListBucket"]

  key_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ListTheBucket"
        Effect   = "Allow"
        Action   = local.bucket_actions
        Resource = local.bucket_arn
      },
      {
        Sid      = "ReadWriteDeleteObjects"
        Effect   = "Allow"
        Action   = local.object_actions
        Resource = "${local.bucket_arn}/*"
      },
    ]
  })

  bucket_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "RefuseAnythingNotOverTls"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [local.bucket_arn, "${local.bucket_arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
    ]
  })
}

resource "aws_s3_bucket" "record" {
  bucket = var.bucket_name
  # Never destroyed by a `terraform destroy` while it holds the record.
  force_destroy = false
  tags          = var.tags
}

resource "aws_s3_bucket_public_access_block" "record" {
  bucket                  = aws_s3_bucket.record.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "record" {
  bucket = aws_s3_bucket.record.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_versioning" "record" {
  bucket = aws_s3_bucket.record.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "record" {
  bucket = aws_s3_bucket.record.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "record" {
  bucket = aws_s3_bucket.record.id
  # Versioning has to be on before a noncurrent-version rule means anything.
  depends_on = [aws_s3_bucket_versioning.record]

  rule {
    id     = "keep-replaced-and-deleted-copies-then-let-go"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = var.noncurrent_version_days
    }
    expiration {
      expired_object_delete_marker = true
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

resource "aws_s3_bucket_policy" "record" {
  bucket = aws_s3_bucket.record.id
  policy = local.bucket_policy
  # A bucket policy written before the public-access block could, for a moment,
  # be the only thing standing between the record and a public grant.
  depends_on = [aws_s3_bucket_public_access_block.record]
}

resource "aws_iam_user" "platform" {
  name = "${var.bucket_name}-platform"
  path = "/construx/"
  tags = var.tags
}

resource "aws_iam_user_policy" "platform" {
  name   = "${var.bucket_name}-read-write-delete-list"
  user   = aws_iam_user.platform.name
  policy = local.key_policy
}

resource "aws_iam_access_key" "platform" {
  user = aws_iam_user.platform.name
}
