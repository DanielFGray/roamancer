# Makes the NixOS firewall's tailscale0 ports real (docs/design/tailnet-routes.md,
# "Who can reach a backend"). tailscaled accepts every packet that arrives on tailscale0
# ahead of the NixOS firewall's chains, so `networking.firewall` cannot close a port to the
# tailnet: Forgejo's port 3000 answered there although only 2222 was open (measured
# 2026-11-24, docs/design/forge-releases.md). Tailscale Serve adds `Tailscale-User-Login` to
# each request and drops the client's copy, so an app may trust the header only when no path
# reaches it except through Serve. A tailnet client that opens an app's port directly forges it.
#
# The raw table runs before the filter chains where tailscaled puts its accept rule, and
# tailscaled does not manage it. A new connection (a TCP SYN) that arrives on tailscale0 for a
# port the firewall does not open to every interface or to tailscale0 is dropped. Replies to
# connections the host started are not SYNs, so they pass. Serve and Services answer inside
# tailscaled, so their ports need no entry.
{ config, lib, ... }:
let
  firewall = config.networking.firewall;
  tailnet = firewall.interfaces.tailscale0;
  ports = firewall.allowedTCPPorts ++ tailnet.allowedTCPPorts;
  ranges = firewall.allowedTCPPortRanges ++ tailnet.allowedTCPPortRanges;
  open = map toString ports ++ map (range: "${toString range.from}:${toString range.to}") ranges;

  rules =
    iptables:
    ''
      ${iptables} -t raw -N tailnet-guard 2>/dev/null || true
      ${iptables} -t raw -F tailnet-guard
      ${iptables} -t raw -D PREROUTING -i tailscale0 -j tailnet-guard 2>/dev/null || true
      ${iptables} -t raw -I PREROUTING -i tailscale0 -j tailnet-guard
    ''
    + lib.concatMapStrings (
      dport: "${iptables} -t raw -A tailnet-guard -p tcp --dport ${dport} -j RETURN\n"
    ) open
    + "${iptables} -t raw -A tailnet-guard -p tcp --syn -j DROP\n";

  remove = iptables: ''
    ${iptables} -t raw -D PREROUTING -i tailscale0 -j tailnet-guard 2>/dev/null || true
    ${iptables} -t raw -F tailnet-guard 2>/dev/null || true
    ${iptables} -t raw -X tailnet-guard 2>/dev/null || true
  '';
in
{
  # An interface exists in `networking.firewall.interfaces` only once something sets it, and
  # `tailnet` above reads it.
  networking.firewall.interfaces.tailscale0.allowedTCPPorts = [ ];
  networking.firewall.extraCommands = rules "iptables" + rules "ip6tables";
  networking.firewall.extraStopCommands = remove "iptables" + remove "ip6tables";
}
