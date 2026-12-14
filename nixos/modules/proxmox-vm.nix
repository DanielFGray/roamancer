# Hardware of the Proxmox VMs (cynic, atheist): SeaBIOS, virtio SCSI disk and network. disk-config.nix declares the disks.

# The VMs' virtio disks must not run with O_DIRECT. In the Proxmox config give each disk
# `cache=writeback`, not the default `cache=none`: cache=none makes QEMU open the qcow2 file
# with O_DIRECT, and on a ZFS dataset (defaults `direct=standard` and
# `zfs_vdev_direct_write_verify=1`) ZFS checksums every Direct I/O write and verifies it before
# committing the block pointer. A guest that changes a page while its write is in flight fails
# that verify, so ZFS returns EIO, QEMU pauses the VM, and the guest clock freezes until an
# operator resumes it. The dataset-wide equivalent is `zfs set direct=disabled <dataset>`.
{ config, lib, pkgs, modulesPath, ... }:
{
  imports = [ (modulesPath + "/profiles/qemu-guest.nix") ];

  boot.initrd.availableKernelModules = [
    "ata_piix"
    "uhci_hcd"
    "virtio_pci"
    "virtio_scsi"
    "sd_mod"
    "sr_mod"
  ];

  # The agent reports guest memory to Proxmox, which then counts page cache as free rather than
  # used. The VM needs `agent: 1` in its Proxmox config as well.
  services.qemuGuest.enable = true;

  nixpkgs.hostPlatform = lib.mkDefault "x86_64-linux";
}
