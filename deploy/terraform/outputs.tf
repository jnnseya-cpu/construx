output "bucket" {
  description = "OBJECT_STORE_BUCKET"
  value       = aws_s3_bucket.record.bucket
}

output "endpoint" {
  description = "OBJECT_STORE_ENDPOINT — the host only, no bucket and no trailing slash, as the runbook requires."
  value       = "https://s3.${var.region}.amazonaws.com"
}

output "access_key_id" {
  description = "OBJECT_STORE_ACCESS_KEY_ID"
  value       = aws_iam_access_key.platform.id
}

output "secret_access_key" {
  description = "OBJECT_STORE_SECRET_ACCESS_KEY"
  value       = aws_iam_access_key.platform.secret
  sensitive   = true
}

# The six lines to append to the host's .env (append — never rewrite it), then
# run deploy/object-store-check.sh. `terraform output -raw env_lines`.
output "env_lines" {
  description = "The OBJECT_STORE_* lines for the host's .env."
  sensitive   = true
  value = join("\n", [
    "OBJECT_STORE_ENDPOINT=https://s3.${var.region}.amazonaws.com",
    "OBJECT_STORE_REGION=${var.region}",
    "OBJECT_STORE_BUCKET=${aws_s3_bucket.record.bucket}",
    "OBJECT_STORE_ACCESS_KEY_ID=${aws_iam_access_key.platform.id}",
    "OBJECT_STORE_SECRET_ACCESS_KEY=${aws_iam_access_key.platform.secret}",
    # Virtual-hosted style on AWS; path style is for R2 and MinIO.
    "OBJECT_STORE_PATH_STYLE=false",
    "",
  ])
}
