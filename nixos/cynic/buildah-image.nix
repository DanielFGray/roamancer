# Platform image for Nomad batch builds: Buildah nested in the builder user's rootless
# Podman, with --isolation chroot. The build job names --storage-driver overlay on each call
# and keeps the storage in a host folder (docs/design/continuous-deployment.md, "Build"). The
# image holds no site facts: a job mounts the node's registry CA folder and passes it to
# buildah with --cert-dir.
{ pkgs }:
let
  registriesConf = pkgs.writeText "registries.conf" ''
    unqualified-search-registries = ["docker.io"]
    short-name-mode = "permissive"
  '';

  # The default for a buildah call that names no driver. vfs works on any storage folder,
  # including the container's own overlay root; the build job names overlay instead.
  storageConf = pkgs.writeText "storage.conf" ''
    [storage]
    driver = "vfs"
  '';

  # Buildah resolves HOME from passwd and refuses to run without a root entry.
  passwd = pkgs.writeText "passwd" "root:x:0:0:root:/root:/bin/sh\n";
  group = pkgs.writeText "group" "root:x:0:\n";
  policy = pkgs.writeText "policy.json" ''{"default":[{"type":"insecureAcceptAnything"}]}'';
in
pkgs.dockerTools.buildLayeredImage {
  name = "platform-buildah";
  tag = "1";
  contents = [
    pkgs.buildah
    pkgs.busybox
    pkgs.cacert
  ];
  fakeRootCommands = ''
    mkdir -p etc/containers root tmp var/tmp
    chmod 1777 tmp var/tmp
    cp ${passwd} etc/passwd
    cp ${group} etc/group
    cp ${registriesConf} etc/containers/registries.conf
    cp ${storageConf} etc/containers/storage.conf
    cp ${policy} etc/containers/policy.json
  '';
  enableFakechroot = true;
  config = {
    Env = [
      "SSL_CERT_FILE=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt"
      "BUILDAH_ISOLATION=chroot"
    ];
  };
}
