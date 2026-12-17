#!/bin/sh
# Keep the worker firewall separate from DSM-managed iptables chains.
set -eu

bridge=${1-}
uplink=${2:?NAS uplink}
wan=${3:-}
previous_wan=${5:-}
workers=10.231.86.0/28
gateway=10.231.86.1
transit=10.231.86.16/30
host=10.231.86.17
router=10.231.86.18
ns=agent-exec-net
case "$bridge" in ""|PN[0-9]*) ;; *) exit 64;; esac
case "$bridge$uplink" in *[!a-zA-Z0-9_]*|'') exit 64;; esac
[ "$(id -u)" -eq 0 ]
[ "$(cat /proc/sys/net/ipv4/ip_forward)" = 1 ]
command -v flock >/dev/null
exec 9>/run/agent-exec-net.lock
flock -x 9
nsrun() { ip netns exec "$ns" "$@"; }
exists() { ip link show "$1" >/dev/null 2>&1; }

python3 -B -c 'import ipaddress,sys; ipaddress.IPv4Address(sys.argv[1]); assert all(ipaddress.IPv4Address(a).is_global and not ipaddress.IPv4Address(a).is_multicast for a in sys.argv[2:] if a)' "${4:-$host}" "$wan" "$previous_wan"

# Exact bridge identity is supplied by the VMM administrator. A private
# bridge may appear only when VMM starts the first worker.
attached=false
if [ -n "$bridge" ] && /usr/bin/ovs-vsctl br-exists "$bridge"; then
    for port in $(/usr/bin/ovs-vsctl list-ports "$bridge"); do
        case "$port" in
            tap[0-9a-f][0-9a-f]*) [ "${#port}" -eq 15 ] || exit 78;;
            aexpvmm) ;;
            *) echo "Unexpected member of VMM bridge: $port" >&2; exit 78;;
        esac
    done
    attached=true
    # The DSM host must not have any address on the worker switch.
    if ip -4 addr show dev "$bridge" | grep -q ' inet '; then
        echo "Remove the existing host IPv4 address on $bridge first." >&2
        exit 78
    fi
    if [ -e "/proc/sys/net/ipv6/conf/$bridge/disable_ipv6" ]; then
        echo 1 > "/proc/sys/net/ipv6/conf/$bridge/disable_ipv6"
    fi
fi

if ! ip netns list | awk -v n="$ns" '$1==n {found=1} END{exit !found}'; then
    ip netns add "$ns"
fi
# Configure the defaults, and then use one restore operation for each
# namespace firewall table. No host firewall table is replaced.
nsrun sysctl -qw net.ipv4.ip_forward=0
nsrun sh -c 'for f in /proc/sys/net/ipv6/conf/*/disable_ipv6; do [ ! -f "$f" ] || echo 1 > "$f"; done'
{
    printf '%s\n' '*filter' ':INPUT DROP [0:0]' ':FORWARD DROP [0:0]' ':OUTPUT DROP [0:0]'
    printf '%s\n' '-A INPUT -i lo -j ACCEPT' '-A OUTPUT -o lo -j ACCEPT'
    printf '%s\n' '-A FORWARD -m conntrack --ctstate INVALID -j DROP'
    printf '%s\n' "-A FORWARD -i aexout -o aexin -d $workers -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT"
    printf '%s\n' "-A FORWARD -i aexin -o aexout -s $workers -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT"
    for port in 22 8443; do
        for source in "$host" "${4:-$host}"; do
            printf '%s\n' "-A FORWARD -i aexout -o aexin -s $source/32 -d $workers -p tcp --dport $port -m conntrack --ctstate NEW -j ACCEPT"
        done
    done
    for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/3; do
        printf '%s\n' "-A FORWARD -i aexin -d $net -j DROP"
    done
    if [ -n "$wan" ]; then
        printf '%s\n' "-A FORWARD -i aexin -d $wan/32 -j DROP"
        if [ -n "$previous_wan" ] && [ "$previous_wan" != "$wan" ]; then
            printf '%s\n' "-A FORWARD -i aexin -d $previous_wan/32 -j DROP"
        fi
        printf '%s\n' "-A FORWARD -i aexin -o aexout -s $workers -m conntrack --ctstate NEW -j ACCEPT"
    fi
    printf '%s\n' COMMIT
} | nsrun iptables-restore -w
nsrun iptables-restore -w <<RULES
*nat
:PREROUTING ACCEPT [0:0]
:INPUT ACCEPT [0:0]
:OUTPUT ACCEPT [0:0]
:POSTROUTING ACCEPT [0:0]
-A POSTROUTING -s $workers -o aexout -m conntrack --ctdir ORIGINAL -j SNAT --to-source $router
COMMIT
RULES

if ! exists aexhost; then
    ip link add aexhost type veth peer name aexout
    ip link set aexout netns "$ns"
fi
if ! exists aexpvmm; then
    ip link add aexpvmm type veth peer name aexin
    ip link set aexin netns "$ns"
fi
for i in aexhost aexpvmm; do
    if [ -e "/proc/sys/net/ipv6/conf/$i/disable_ipv6" ]; then echo 1 > "/proc/sys/net/ipv6/conf/$i/disable_ipv6"; fi
done
nsrun ip link set lo up
nsrun ip addr replace "$router/30" dev aexout
nsrun ip link set aexout up
nsrun ip addr replace "$gateway/28" dev aexin
nsrun ip link set aexin up
nsrun ip route replace default via "$host" dev aexout
ip addr replace "$host/30" dev aexhost
ip link set aexhost up
ip route replace "$workers" via "$router" dev aexhost src "$host"
if [ -n "$wan" ] && ! iptables -w -t nat -C POSTROUTING -s "$router/32" -o "$uplink" -j MASQUERADE; then
    iptables -w -t nat -I POSTROUTING 1 -s "$router/32" -o "$uplink" -j MASQUERADE
fi
old_bridge=$(/usr/bin/ovs-vsctl port-to-br aexpvmm 2>/dev/null || :)
if [ -n "$old_bridge" ] && { [ "$attached" != true ] || [ "$old_bridge" != "$bridge" ]; }; then
    /usr/bin/ovs-vsctl --if-exists del-port "$old_bridge" aexpvmm
fi
if [ "$attached" = true ]; then
    /usr/bin/ovs-vsctl --may-exist add-port "$bridge" aexpvmm
    ip link set "$bridge" up
    ip link set aexpvmm up
fi
nsrun sysctl -qw net.ipv4.ip_forward=1
