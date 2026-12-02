#!/usr/bin/env bash
# Baseline: raw ngit CLI latency in an isolated env (no signer, no user creds).
set -u
export PATH=$HOME/.local/bin:$PATH
B=$(mktemp -d /tmp/ngit-bench.XXXX)
mkdir -p $B/home; printf '[nostr]\n\tsigner-socket = false\n' > $B/gitconfig
export HOME=$B/home GIT_CONFIG_GLOBAL=$B/gitconfig GIT_CONFIG_NOSYSTEM=1 XDG_CONFIG_HOME=$B/home/.config XDG_DATA_HOME=$B/home/.local/share XDG_CACHE_HOME=$B/home/.cache
git init -q $B/scratch; cd $B/scratch
R='nostr://npub1m5tu2t8fynfw46hcm779qtnltt74uc6fzmf6t0l2zxwsy5uutens6mxx2f/relay.ngit.dev/routstrd-pro'
PR=nevent1qqsxr46386t7qhma9z629mnnyjtp2psw8pkr6mh2qlg0znw627g832cpz3mhxue69uhhyetvv9ujumn8d96zuer9wcwax52j
IS=nevent1qqswgnc26l7wl6sf69dshddu85flupjgxx9f3n9k9ghq7xzry9ert3gpz3mhxue69uhhyetvv9ujumn8d96zuer9wclxpldq
t(){ local s=$(date +%s%N); "$@" >/dev/null 2>&1; local rc=$?; echo "$(( ($(date +%s%N)-s)/1000000 ))ms rc=$rc"; }
for mode in "" "--offline"; do
 for i in 1 2 3; do
  echo "[$mode run$i] repo        $(t ngit --repo $R repo --json $mode)"
  echo "[$mode run$i] pr list     $(t ngit --repo $R pr list --status open,draft,closed,applied --json $mode)"
  echo "[$mode run$i] pr view     $(t ngit --repo $R pr view $PR --comments --json $mode)"
  echo "[$mode run$i] issue list  $(t ngit --repo $R issue list --json $mode)"
  echo "[$mode run$i] issue view  $(t ngit --repo $R issue view $IS --comments --json $mode)"
  echo "[$mode run$i] ci status   $(t ngit --repo $R ci status $PR --json $mode)"
 done
done
rm -rf $B
