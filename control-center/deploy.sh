#!/usr/bin/env bash
# Run in Azure Cloud Shell Bash. Build-only also works without Azure credentials.
set -euo pipefail

bundle_dir=$(cd "$(dirname "$0")" && pwd)
app_name=api-portal
resource_group=rg-ninamaju-dev-test
expected_host=api-portal-fqbmfrdpb8erc6fg.malaysiawest-01.azurewebsites.net
public_origin=https://airpc.my
sql_server=ninaos-dev-fat6qw25czney.database.windows.net
sql_database=api-portal

usage() {
  echo 'Usage: bash deploy.sh [--build-only | --skip-probe]'
}
case "${1:-}" in
  '') mode=deploy ;;
  --build-only) mode=build ;;
  --skip-probe) mode=skip-probe ;;
  --help|-h) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac
if (( $# > 1 )); then usage >&2; exit 2; fi

for command_name in zip curl; do
  command -v "$command_name" >/dev/null || { echo "Missing $command_name. Use Azure Cloud Shell Bash." >&2; exit 1; }
done
if [[ "$mode" != build ]]; then
  command -v az >/dev/null || { echo 'Open Azure Cloud Shell Bash or install Azure CLI and sign in.' >&2; exit 1; }
  subscription_id=$(az account show --query id --output tsv)
  if [[ -z "$subscription_id" ]]; then
    echo 'Select the subscription containing the existing api-portal Web App.' >&2; exit 1
  fi
  target=(--subscription "$subscription_id" --resource-group "$resource_group" --name "$app_name")
  hostname=$(az webapp show "${target[@]}" --query defaultHostName --output tsv)
  if [[ "$hostname" != "$expected_host" ]]; then
    echo "Expected $expected_host. Azure returned ${hostname:-no hostname}. Check the selected subscription and app." >&2
    exit 1
  fi
  if [[ "$mode" != skip-probe ]]; then
    command -v python3 >/dev/null || { echo 'Install Python 3 for the HTTP checks or run with --skip-probe.' >&2; exit 1; }
    [[ -f "$bundle_dir/tests/verify-http.py" ]] || { echo 'Extract the entire backend bundle including tests/verify-http.py.' >&2; exit 1; }
  fi
  echo "Target: subscription $subscription_id / $resource_group / $app_name ($hostname)"
fi

tmp_dir=$(mktemp -d)
trap 'rm -rf -- "$tmp_dir"' EXIT
if ! command -v dotnet >/dev/null || ! dotnet --list-sdks | grep -E '^10\.' >/dev/null; then
  curl --fail --silent --show-error --location --retry 2 --proto '=https' \
    https://dot.net/v1/dotnet-install.sh --output "$tmp_dir/dotnet-install.sh"
  bash "$tmp_dir/dotnet-install.sh" --channel 10.0 --quality GA --install-dir "$tmp_dir/sdk"
  export DOTNET_ROOT="$tmp_dir/sdk"
  export PATH="$DOTNET_ROOT:$PATH"
fi

dotnet publish "$bundle_dir/backend/Airpc.Login.csproj" --configuration Release \
  --runtime linux-x64 --self-contained false -p:UseAppHost=false --output "$tmp_dir/publish"
(
  cd "$tmp_dir/publish"
  zip -q -r "$tmp_dir/publish.zip" .
)
if [[ "$mode" == build ]]; then
  output_dir=$(mktemp -d "$PWD/airpc-build.XXXXXX")
  mv "$tmp_dir/publish.zip" "$output_dir/api-portal-publish.zip"
  echo "Built App Service package: $output_dir/api-portal-publish.zip"
  exit 0
fi

https_only=$(az webapp show "${target[@]}" --query httpsOnly --output tsv)
if [[ "$https_only" != [Tt][Rr][Uu][Ee] ]]; then
  az webapp update "${target[@]}" --https-only true --output none
fi
az webapp config appsettings set "${target[@]}" --settings \
  "AIRPC_SQL_SERVER=$sql_server" "AIRPC_SQL_DATABASE=$sql_database" \
  "AIRPC_PUBLIC_ORIGIN=$public_origin" --output none
az webapp deploy "${target[@]}" --type zip --src-path "$tmp_dir/publish.zip" --output none
echo 'Azure accepted the backend deployment.'
if [[ "$mode" == skip-probe ]]; then
  echo "To verify later: python3 tests/verify-http.py https://$hostname"
  exit 0
fi
# During startup App Service can briefly return a platform page or the previous build.
for attempt in 1 2 3 4 5 6; do
  if python3 "$bundle_dir/tests/verify-http.py" "https://$hostname"; then
    echo 'Backend routes verified. Publish the Netlify site and test a signed-in database read.'
    exit 0
  fi
  if [[ "$attempt" != 6 ]]; then sleep 5; fi
done
echo "Deployment was submitted, but the backend HTTP checks have not passed. Check App Service Log stream and retry: python3 tests/verify-http.py https://$hostname" >&2
exit 1
