#!/usr/bin/env bash
# Create the API, the table and the IoT rules in the AWS account you are signed in to.
# Shows the changes and asks before it makes them.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../api"
stack="${STACK:-homelink}"
export AWS_PAGER=""
account="$(aws sts get-caller-identity --query Account --output text)"
budgets="$(aws budgets describe-budgets --account-id "$account" --query 'length(Budgets || `[]`)' --output text)"
if [ "$budgets" = 0 ]; then
  echo "This account has no budget alert. Create one first: https://console.aws.amazon.com/billing/home#/budgets" >&2
  exit 1
fi
bucket="$stack-deploy-$account"
echo "Account $account: stack $stack, and bucket $bucket for the code."
if [ "${1:-}" != "--yes" ]; then
  read -r -p "Create them? [y/N] " answer
  [ "$answer" = y ] || exit 1
fi
# The bundle needs no compiled packages.
[ -x node_modules/.bin/esbuild ] || npm ci --ignore-scripts
npm run bundle
mkdir -p ../analytics/out
[ ! -f ../analytics/out/fleet.json ] || cp ../analytics/out/fleet.json lambda/fleet.json
aws s3api head-bucket --bucket "$bucket" 2>/dev/null || aws s3 mb "s3://$bucket"
aws s3api put-bucket-tagging --bucket "$bucket" --tagging 'TagSet=[{Key=project,Value=HomeLinkIoT}]'
packaged="$(mktemp)"
trap 'rm -f "$packaged"' EXIT
aws cloudformation package --template-file infra/template.yaml --s3-bucket "$bucket" \
  --output-template-file "$packaged" > /dev/null
aws cloudformation deploy --stack-name "$stack" --template-file "$packaged" \
  --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND --tags project=HomeLinkIoT \
  --no-fail-on-empty-changeset --parameter-overrides \
  "ApiKey=$(openssl rand -hex 24)" \
  "IotEndpoint=$(aws iot describe-endpoint --endpoint-type iot:Data-ATS --query endpointAddress --output text)"
aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Outputs[].[OutputKey,OutputValue]' --output text
