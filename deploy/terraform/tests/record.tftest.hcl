# `terraform test` — no AWS account is touched: the provider is mocked, and
# what is asserted is what this configuration asks AWS for.

mock_provider "aws" {
  mock_resource "aws_iam_access_key" {
    defaults = {
      id     = "AKIAMOCKMOCKMOCKMOCK"
      secret = "mock-secret-not-a-real-credential"
    }
  }
}

variables {
  bucket_name = "construx-record-test"
  region      = "eu-west-2"
}

run "the_bucket_is_private_versioned_and_encrypted" {
  command = apply

  assert {
    condition = (
      aws_s3_bucket_public_access_block.record.block_public_acls &&
      aws_s3_bucket_public_access_block.record.block_public_policy &&
      aws_s3_bucket_public_access_block.record.ignore_public_acls &&
      aws_s3_bucket_public_access_block.record.restrict_public_buckets
    )
    error_message = "Every public-access switch must be on: a public bucket is the whole record on the open internet."
  }

  assert {
    condition     = aws_s3_bucket_ownership_controls.record.rule[0].object_ownership == "BucketOwnerEnforced"
    error_message = "ACLs must be disabled, so no object can be granted to anybody by an ACL."
  }

  assert {
    condition     = aws_s3_bucket_versioning.record.versioning_configuration[0].status == "Enabled"
    error_message = "Versioning must be on, so a deleted or overwritten copy is recoverable."
  }

  assert {
    condition     = one(aws_s3_bucket_server_side_encryption_configuration.record.rule).apply_server_side_encryption_by_default[0].sse_algorithm == "AES256"
    error_message = "Objects must be encrypted at rest."
  }

  assert {
    condition     = aws_s3_bucket.record.force_destroy == false
    error_message = "A destroy must never empty the bucket that holds the record."
  }
}

run "replaced_and_deleted_copies_are_kept_for_the_window_then_let_go" {
  command = apply

  assert {
    condition     = aws_s3_bucket_lifecycle_configuration.record.rule[0].noncurrent_version_expiration[0].noncurrent_days == 30
    error_message = "The default recovery window is 30 days."
  }

  assert {
    condition     = aws_s3_bucket_lifecycle_configuration.record.rule[0].abort_incomplete_multipart_upload[0].days_after_initiation == 7
    error_message = "Abandoned uploads must not be paid for forever."
  }
}

run "only_tls_is_answered" {
  command = apply

  assert {
    condition = anytrue([
      for statement in jsondecode(aws_s3_bucket_policy.record.policy).Statement :
      statement.Effect == "Deny" && statement.Principal == "*" && statement.Condition.Bool["aws:SecureTransport"] == "false"
    ])
    error_message = "The bucket policy must refuse every request not made over TLS."
  }
}

run "the_key_can_do_exactly_what_the_platform_does" {
  command = apply

  assert {
    condition = toset(flatten([
      for statement in jsondecode(aws_iam_user_policy.platform.policy).Statement : statement.Action
    ])) == toset(["s3:ListBucket", "s3:PutObject", "s3:GetObject", "s3:DeleteObject"])
    error_message = "The key gets list, put, get and delete — delete because the rotation prunes — and nothing else."
  }

  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_user_policy.platform.policy).Statement :
      statement.Effect == "Allow" && !contains(flatten([statement.Action]), "s3:*") && startswith(statement.Resource, "arn:aws:s3:::construx-record-test")
    ])
    error_message = "Every grant is on this bucket alone, and none is a wildcard action."
  }
}

run "the_outputs_are_the_six_lines_the_runbook_asks_for" {
  command = apply

  assert {
    condition     = output.endpoint == "https://s3.eu-west-2.amazonaws.com"
    error_message = "The endpoint is the host only — no bucket, no trailing slash."
  }

  assert {
    condition = alltrue([
      for line in [
        "OBJECT_STORE_ENDPOINT=https://s3.eu-west-2.amazonaws.com",
        "OBJECT_STORE_REGION=eu-west-2",
        "OBJECT_STORE_BUCKET=construx-record-test",
        "OBJECT_STORE_ACCESS_KEY_ID=AKIAMOCKMOCKMOCKMOCK",
        "OBJECT_STORE_SECRET_ACCESS_KEY=mock-secret-not-a-real-credential",
        "OBJECT_STORE_PATH_STYLE=false",
      ] : contains(split("\n", output.env_lines), line)
    ])
    error_message = "env_lines must carry the six OBJECT_STORE_* values, path style off for AWS."
  }
}

run "a_bucket_name_aws_would_refuse_is_refused_here_first" {
  command = plan

  variables {
    bucket_name = "Construx_Record"
  }

  expect_failures = [var.bucket_name]
}

run "a_recovery_window_under_a_week_is_refused" {
  command = plan

  variables {
    noncurrent_version_days = 1
  }

  expect_failures = [var.noncurrent_version_days]
}

run "a_region_that_is_not_one_is_refused" {
  command = plan

  variables {
    region = "london"
  }

  expect_failures = [var.region]
}
