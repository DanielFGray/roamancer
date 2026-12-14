# What every host shares: boot, SSH, the operator's account, sudo and the operator's shell tools.
{ pkgs, site, ... }:
let
  operator = site.operator;
in
{
  imports = [
    ./proxmox-vm.nix
    ./disk-config.nix
    ./deploy-repos.nix
    ./tailnet-guard.nix
  ];

  # disko sets the GRUB device from disk-config.nix.
  boot.loader.grub.enable = true;

  services.tailscale.enable = true;

  services.openssh = {
    enable = true;
    settings = {
      PasswordAuthentication = false;
      # Without this, sshd still offers keyboard-interactive login, which PAM
      # answers with a password prompt.
      KbdInteractiveAuthentication = false;
      PermitRootLogin = "no";
    };
  };

  programs.zsh.enable = true;

  # Git hosts the bare repositories that builds on a host read from. The rest are the
  # command-line tools that the dotfiles' shell configs and the operator's workflow call.
  environment.systemPackages = with pkgs; [
    git
    ripgrep
    fd
    jq
    hyperfine
    ast-grep
    neovim
    fzf
    zoxide
    bat
    lsd
    tree
    rsync
    lsof
    psmisc
    htop
  ];

  users.users.${operator.name} = {
    isNormalUser = true;
    shell = pkgs.zsh;
    extraGroups = [ "wheel" ];
    openssh.authorizedKeys.keys = operator.sshKeys;
  };

  # sudo is the line between the operator's shell, which coding agents can reach through
  # the operator's ssh key, and root, which holds the Nomad and OpenBao credentials. Root
  # is locked, so without the operator's password nobody can become root; each host says
  # where that password comes from.
  security.sudo.wheelNeedsPassword = true;
  # One password covers a sitting: sudo remembers it for 30 minutes across every session of
  # the operator, not only the terminal it was typed in, because each `ops rebuild` is a new
  # `ssh -t` terminal. While that window is open, any process of the operator on this host,
  # an agent's included, can use sudo; the window opens only when the operator types the
  # password.
  security.sudo.extraConfig = ''
    Defaults timestamp_type=global
    Defaults timestamp_timeout=30
  '';

  # Host configuration is built from the reviewed commit that `ops rebuild` pushes, never
  # from /etc/nixos. An older copy-by-hand flow left that folder owned by the operator, so
  # an agent in the operator's shell could change the settings root builds, such as
  # wheelNeedsPassword. Remove it on the first activation: /etc is root-owned, so the
  # operator cannot create it again, and a `nixos-rebuild --flake path:/etc/nixos` fails
  # instead of building a stale copy. NixOS's dry activation skips this script.
  system.activationScripts.remove-etc-nixos = ''
    if [ -e /etc/nixos ]; then
      echo "removing /etc/nixos: host configuration comes from the reviewed git commit" >&2
      rm -rf /etc/nixos
    fi
  '';

  nix.settings.experimental-features = [ "nix-command" "flakes" ];
  # Each rebuild adds a system closure to the store, and nothing else removes the old ones.
  # Collect weekly, and keep two weeks of generations to roll back to. min-free makes a build
  # collect garbage when less than 2 GiB is free, so a rebuild does not fail on a full disk.
  nix.gc = {
    automatic = true;
    dates = "weekly";
    options = "--delete-older-than 14d";
  };
  nix.settings.min-free = 2147483648;
}
