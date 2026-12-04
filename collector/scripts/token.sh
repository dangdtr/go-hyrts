#!/usr/bin/env bash
# Manage ingest tokens of the hyrts collector. Only the SHA-256 of a token is
# stored in D1; the token itself is printed once.
#
#   scripts/token.sh create <name> <projects> [--local]   projects: "*", a project, or "prefix*", comma-separated
#   scripts/token.sh revoke <name> [--local]
#   scripts/token.sh list [--local]
set -euo pipefail
cd "$(dirname "$0")/.."

where=--remote
args=()
for a in "$@"; do
	if [[ $a == --local ]]; then where=--local; else args+=("$a"); fi
done
set -- "${args[@]}"

sql() { npx wrangler d1 execute hyrts "$where" --command "$1" >&2; }
name_re='^[a-z0-9][-a-z0-9._]{0,62}$'
name_ok() { [[ $1 =~ $name_re ]] || { echo "name: lowercase letters, digits, . _ - (max 63)" >&2; exit 2; }; }

case "${1:-}" in
create)
	[[ $# -eq 3 ]] || { echo "usage: $0 create <name> <projects> [--local]" >&2; exit 2; }
	name_ok "$2"
	re='^[-A-Za-z0-9._/*,~]+$' # bash 3.2 regex: no bounds above 255
	[[ $3 =~ $re && ${#3} -le 500 ]] || { echo "projects: comma-separated project names, * and prefix*" >&2; exit 2; }
	token="hyrts_$(openssl rand -hex 24)"
	hash=$(printf '%s' "$token" | shasum -a 256 | cut -d' ' -f1)
	sql "INSERT INTO tokens (hash, name, projects, created) VALUES ('$hash', '$2', '$3', $(date +%s)000)"
	echo "$token"
	;;
revoke)
	[[ $# -eq 2 ]] || { echo "usage: $0 revoke <name> [--local]" >&2; exit 2; }
	name_ok "$2"
	sql "UPDATE tokens SET revoked = $(date +%s)000 WHERE name = '$2'"
	;;
list)
	npx wrangler d1 execute hyrts "$where" --command \
		"SELECT name, projects, datetime(created / 1000, 'unixepoch') AS created, datetime(revoked / 1000, 'unixepoch') AS revoked FROM tokens ORDER BY created"
	;;
*)
	sed -n '2,9p' "$0" >&2
	exit 2
	;;
esac
