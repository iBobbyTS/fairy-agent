#!/bin/sh
set -eu
: "${CHAT_EXEC_NETWORK_HOME:?}"
: "${CHAT_EXEC_NETWORK_ID:?}"
: "${CHAT_EXEC_NETWORK_UPLINK:?}"
: "${CHAT_EXEC_NETWORK_ADMIN_IP:?}"
previous=
if [ -f "$CHAT_EXEC_NETWORK_HOME/last-wan" ]; then
    read -r previous < "$CHAT_EXEC_NETWORK_HOME/last-wan"
fi
wan=
if trace=$(curl -4 -fSs --interface "$CHAT_EXEC_NETWORK_UPLINK" --connect-timeout 3 --max-time 6 https://www.cloudflare.com/cdn-cgi/trace); then
    candidate=$(printf '%s\n' "$trace" | awk -F= '$1=="ip" {print $2; exit}')
    if python3 -B -c 'import ipaddress,sys; address=ipaddress.IPv4Address(sys.argv[1]); assert address.is_global and not address.is_multicast' "$candidate"; then
        wan=$candidate
    fi
fi
if ! bridge=$(python3 -B "$CHAT_EXEC_NETWORK_HOME/vmm-private-bridge.py" "$CHAT_EXEC_NETWORK_ID"); then
    bridge=
fi
sh "$CHAT_EXEC_NETWORK_HOME/vmm-private-network.sh" "$bridge" "$CHAT_EXEC_NETWORK_UPLINK" "$wan" "$CHAT_EXEC_NETWORK_ADMIN_IP" "$previous"
if [ -n "$wan" ] && [ "$wan" != "$previous" ]; then
    printf '%s\n' "$wan" > "$CHAT_EXEC_NETWORK_HOME/.last-wan"
    mv "$CHAT_EXEC_NETWORK_HOME/.last-wan" "$CHAT_EXEC_NETWORK_HOME/last-wan"
fi
