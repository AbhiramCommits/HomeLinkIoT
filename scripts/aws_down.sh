#!/usr/bin/env bash
# Delete everything scripts/aws_up.sh and scripts/aws_check.py created, then list what is left.
set -euo pipefail
stack="${STACK:-homelink}"
export AWS_PAGER=""
account="$(aws sts get-caller-identity --query Account --output text)"
bucket="$stack-deploy-$account"
if [ "${1:-}" != "--yes" ]; then
  read -r -p "Delete stack $stack and bucket $bucket in account $account? [y/N] " answer
  [ "$answer" = y ] || exit 1
fi
aws cloudformation delete-stack --stack-name "$stack"
aws cloudformation wait stack-delete-complete --stack-name "$stack"
if aws s3api head-bucket --bucket "$bucket" 2>/dev/null; then
  aws s3 rb "s3://$bucket" --force > /dev/null
fi
echo "Still tagged project=HomeLinkIoT (AWS can list deleted resources for a while):"
aws resourcegroupstaggingapi get-resources --tag-filters Key=project,Values=HomeLinkIoT \
  --query 'ResourceTagMappingList[].ResourceARN' --output text
echo "Things named homelink-check-*:"
aws iot list-things --query "things[?starts_with(thingName, 'homelink-check-')].thingName" --output text
