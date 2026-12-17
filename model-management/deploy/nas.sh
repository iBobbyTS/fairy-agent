#!/bin/sh
set -eu
project=$1
candidate=$2
release=$3
docker=/usr/local/bin/docker
export MODEL_RELEASE=$release
install -d -m 0700 "$project"
env_file=$project/.env
if [ ! -f "$env_file" ]; then
  umask 077
  token=$(openssl rand -hex 32)
  printf 'MODEL_ADMIN_TOKEN=%s\n' "$token" > "$env_file.new"
  mv "$env_file.new" "$env_file"
fi
if ! "$docker" network inspect fairy-models >/dev/null 2>&1; then
  "$docker" network create --internal fairy-models >/dev/null
fi
[ "$("$docker" network inspect --format '{{.Internal}}' fairy-models)" = true ]
for volume in fairy-models_chat fairy-models_ambient fairy-models_memory; do
  "$docker" volume create "$volume" >/dev/null
  if [ "$volume" = fairy-models_memory ]; then
    # New projection files inherit Memory’s GID even after atomic replacement.
    permissions='chown 1000:10001 /projection && chmod 2750 /projection'
  else
    permissions='chown 1000:1000 /projection && chmod 0700 /projection'
  fi
  "$docker" run --rm --network none --user 0 -v "$volume:/projection" --entrypoint sh \
    "fairy/model-management:$release" -c "$permissions"
done
compose() {
  file=$1
  shift
  "$docker" compose --project-directory "$project" --env-file "$env_file" -f "$file" "$@"
}

if ! compose "$candidate" up -d --no-build --wait --wait-timeout 120; then
  if [ -f "$project/release" ] && [ -f "$project/compose.yaml" ]; then
    MODEL_RELEASE=$(cat "$project/release")
    compose "$project/compose.yaml" up -d --no-build --wait --wait-timeout 120
  fi
  exit 1
fi
install -m 0600 "$candidate" "$project/compose.yaml"
printf '%s\n' "$release" > "$project/release"
printf 'Fairy model management deployed as %s\n' "$release"
