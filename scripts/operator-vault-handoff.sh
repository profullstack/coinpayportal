#!/usr/bin/env bash
# Hand CoinPay's operator unlock from the old container to the new one on a
# deploy, so a redeploy does not lock the vault (src/lib/wallets/operator-handoff.ts).
#
#   operator-vault-handoff.sh export <container>   prints the handoff JSON on stdout (keep it in a variable, never a file)
#   operator-vault-handoff.sh import <container>   reads that JSON on stdin, prints {"ok":..,"expires_at":..}
#   operator-vault-handoff.sh rotate-gas-relayer <container> [--force]
#                                                  gives the EVM gas relayer a fresh key of its own (needs the
#                                                  unlock), prints {"ok":true,"address":..,"previous":..}; fund the new address
#   operator-vault-handoff.sh rotate-generation <container> <N>
#                                                  new generation N of every payment seed (needs the unlock); prints public
#                                                  info only: retired fingerprints, new float addresses, pool purge count
#   operator-vault-handoff.sh export-system-keys <container>
#   operator-vault-handoff.sh export-legacy-floats <container>
#                                                  SECRETS on stdout: pipe straight into logicsrc / the sweep, never a tty or file
#
# deploy-app.sh on dev2:
#   H=$(scripts/operator-vault-handoff.sh export "$OLD_CID" 2>/dev/null || true)    # before compose up
#   printf '%s' "$H" | scripts/operator-vault-handoff.sh import "$NEW_CID"          # after it is healthy
#
# The data key only ever crosses stdin/stdout pipes (never argv, so not in ps).
set -euo pipefail
op=${1:?usage: operator-vault-handoff.sh export|import|rotate-gas-relayer|rotate-generation|add-system-mnemonic|export-system-keys <container> [arg]}
cid=${2:?container id or name}
sock=${OPERATOR_HANDOFF_SOCKET:-/run/coinpay-operator/handoff.sock}

# Runs inside the container: send stdin as one line to the socket, print the reply.
client='const net=require("net");let i="";process.stdin.setEncoding("utf8");
process.stdin.on("data",d=>i+=d).on("end",()=>{const c=net.connect(process.argv[1],()=>c.write(i.trim()+"\n"));
let o="";c.setEncoding("utf8");c.on("data",d=>o+=d);c.on("end",()=>process.stdout.write(o));
c.on("error",e=>{process.stderr.write("handoff socket: "+e.message+"\n");process.exit(1)})});'

case "$op" in
  export)
    out=$(printf '{"op":"export"}' | docker exec -i "$cid" node -e "$client" "$sock")
    case "$out" in *'"ok":true'*) printf '%s' "$out" ;; *) echo "${out:-no reply}" | sed 's/"data_key":"[^"]*"/"data_key":"…"/' >&2; exit 1 ;; esac
    ;;
  import)
    in=$(cat)
    [ -n "$in" ] || { echo "nothing to import" >&2; exit 1; }
    # Turn the export reply into an import request without the key touching argv.
    req=$(printf '%s' "$in" | sed 's/"ok":true,//; s/^{/{"op":"import",/')
    # The new process may still be starting its socket: retry for ~30s.
    for _ in $(seq 1 15); do
      if out=$(printf '%s' "$req" | docker exec -i "$cid" node -e "$client" "$sock" 2>/dev/null) && [ -n "$out" ]; then
        printf '%s\n' "$out"
        case "$out" in *'"ok":true'*) exit 0 ;; *) exit 1 ;; esac
      fi
      sleep 2
    done
    echo "handoff socket never answered in $cid" >&2; exit 1
    ;;
  rotate-gas-relayer)
    force=false; [ "${3:-}" = "--force" ] && force=true
    out=$(printf '{"op":"rotate-gas-relayer","force":%s}' "$force" | docker exec -i "$cid" node -e "$client" "$sock")
    printf '%s\n' "${out:-no reply}"
    case "$out" in *'"ok":true'*) exit 0 ;; *) exit 1 ;; esac
    ;;
  add-system-mnemonic)
    name=${3:?SYSTEM_MNEMONIC_<CHAIN> name}
    [[ $name =~ ^SYSTEM_MNEMONIC_[A-Z0-9_]+$ ]] || { echo "name must be SYSTEM_MNEMONIC_<CHAIN>" >&2; exit 2; }
    out=$(printf '{"op":"add-system-mnemonic","name":"%s"}' "$name" | docker exec -i "$cid" node -e "$client" "$sock")
    printf '%s\n' "${out:-no reply}"
    case "$out" in *'"ok":true'*) exit 0 ;; *) exit 1 ;; esac
    ;;
  rotate-generation)
    gen=${3:?generation number}
    [[ $gen =~ ^[0-9]+$ ]] || { echo "generation must be a number" >&2; exit 2; }
    out=$(printf '{"op":"rotate-generation","generation":%s}' "$gen" | docker exec -i "$cid" node -e "$client" "$sock")
    printf '%s\n' "${out:-no reply}"
    case "$out" in *'"ok":true'*) exit 0 ;; *) exit 1 ;; esac
    ;;
  export-system-keys|export-legacy-floats)
    [ -t 1 ] && { echo "refusing to print secrets to a terminal: pipe stdout into the consumer" >&2; exit 2; }
    out=$(printf '{"op":"%s"}' "$op" | docker exec -i "$cid" node -e "$client" "$sock")
    case "$out" in *'"ok":true'*) printf '%s' "$out" ;; *) echo "${out:-no reply}" >&2; exit 1 ;; esac
    ;;
  *) echo "unknown op: $op" >&2; exit 2 ;;
esac
