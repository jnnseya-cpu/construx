terraform {
  # 1.7 is the first with mock providers, which tests/ uses.
  required_version = ">= 1.7.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.0.0, < 7.0.0"
    }
  }
}

# Credentials come from the operator's own environment (AWS_PROFILE, or
# AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY for an administrator) — never
# from a file in this repository, and never the key this configuration makes.
provider "aws" {
  region = var.region
}
