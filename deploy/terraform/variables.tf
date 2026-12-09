variable "bucket_name" {
  description = "The bucket's name. Globally unique across AWS; lower case, digits, dots and hyphens, 3 to 63 characters."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$", var.bucket_name)) && !can(regex("\\.\\.", var.bucket_name))
    error_message = "A bucket name is 3 to 63 characters of lower-case letters, digits, dots and hyphens, starting and ending with a letter or digit, with no two dots together."
  }
}

variable "region" {
  description = "The AWS region the bucket lives in. Not the host's region: somewhere the host's failure does not reach."
  type        = string

  validation {
    condition     = can(regex("^[a-z]{2}(-gov)?-[a-z]+-[0-9]$", var.region))
    error_message = "A region is written like eu-west-2 or us-east-1."
  }
}

variable "noncurrent_version_days" {
  description = "How long a replaced or deleted object stays recoverable. The platform's own rotation deletes; this is the window to notice a deletion that should not have happened."
  type        = number
  default     = 30

  validation {
    condition     = var.noncurrent_version_days >= 7 && var.noncurrent_version_days <= 3650
    error_message = "Between 7 and 3650 days: under a week is shorter than anybody notices a loss in."
  }
}

variable "tags" {
  description = "Tags on the bucket and the key's user."
  type        = map(string)
  default     = { system = "construx", purpose = "off-host-record" }
}
