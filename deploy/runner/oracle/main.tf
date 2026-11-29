# A Dispand runner on Oracle Cloud, as a Resource Manager stack (stack.zip holds this file,
# schema.yaml and ../cloud-init.sh, at its root): one Canonical Ubuntu 24.04 instance that runs
# cloud-init.sh as its user data, in a VCN of its own whose only ingress is SSH from the addresses
# given. No dynamic group and no policy: the instance gets no permissions. Pair it over SSH.
terraform {
  # Resource Manager runs Terraform 1.5.x.
  required_version = ">= 1.5"
  required_providers {
    oci = { source = "oracle/oci", version = "~> 9.15" }
  }
}

# Filled by Resource Manager.
variable "tenancy_ocid" { type = string }
variable "compartment_ocid" { type = string }
variable "region" { type = string }

variable "ssh_public_key" {
  type        = string
  description = "The SSH public key to sign in with, to pair the runner."
}

variable "ssh_source_cidr" {
  type        = string
  description = "The addresses allowed to reach SSH (yours, such as 203.0.113.7/32)."
  validation {
    condition     = can(regex("^\\d{1,3}(\\.\\d{1,3}){3}/\\d{1,2}$", var.ssh_source_cidr))
    error_message = "Give an IPv4 CIDR, such as 203.0.113.7/32."
  }
}

variable "runner_image" {
  type        = string
  description = "The runner image to run, the one Dispand names when you add a runner (built from its own commit)."
  default     = "ghcr.io/polystartup/dispand-runner:latest"
  # An image reference only: it goes into the user data's shell, quoted.
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9./_-]*(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?$", var.runner_image))
    error_message = "Give an image reference, such as ghcr.io/polystartup/dispand-runner:sha-0123456."
  }
}

variable "shape" {
  type        = string
  description = "VM.Standard.E5.Flex (AMD, amd64) or VM.Standard.A1.Flex (Ampere, arm64)."
  default     = "VM.Standard.E5.Flex"
  validation {
    condition     = contains(["VM.Standard.E5.Flex", "VM.Standard.A1.Flex"], var.shape)
    error_message = "Choose VM.Standard.E5.Flex or VM.Standard.A1.Flex."
  }
}

provider "oci" {
  region = var.region
}

locals {
  name = "dispand-runner"
  # 2 vCPUs either way: an AMD OCPU is 2 vCPUs, an Ampere one is 1. The Ampere size fits the Always
  # Free allowance.
  size = {
    "VM.Standard.E5.Flex" = { ocpus = 1, memory_in_gbs = 8 }
    "VM.Standard.A1.Flex" = { ocpus = 2, memory_in_gbs = 12 }
  }[var.shape]
}

data "oci_identity_availability_domains" "all" {
  compartment_id = var.tenancy_ocid
}

# Canonical's newest Ubuntu 24.04 build for the shape (x86 or aarch64). The list also holds the
# compartment's custom images, which can carry the same OS fields: only Oracle's platform images, which
# belong to no compartment, are taken (none found fails the plan).
data "oci_core_images" "ubuntu" {
  compartment_id           = var.compartment_ocid
  operating_system         = "Canonical Ubuntu"
  operating_system_version = "24.04"
  shape                    = var.shape
  sort_by                  = "TIMECREATED"
  sort_order               = "DESC"
}

resource "oci_core_vcn" "runner" {
  compartment_id = var.compartment_ocid
  display_name   = local.name
  cidr_blocks    = ["10.0.0.0/24"]
}

resource "oci_core_internet_gateway" "runner" {
  compartment_id = var.compartment_ocid
  vcn_id         = oci_core_vcn.runner.id
  display_name   = local.name
  enabled        = true
}

resource "oci_core_route_table" "runner" {
  compartment_id = var.compartment_ocid
  vcn_id         = oci_core_vcn.runner.id
  display_name   = local.name
  route_rules {
    network_entity_id = oci_core_internet_gateway.runner.id
    destination       = "0.0.0.0/0"
    destination_type  = "CIDR_BLOCK"
  }
}

# The subnet's only list, so the VCN's default one (which opens SSH) is never attached: SSH from the
# addresses given, and the ICMP "fragmentation needed" messages Path MTU Discovery needs.
resource "oci_core_security_list" "runner" {
  compartment_id = var.compartment_ocid
  vcn_id         = oci_core_vcn.runner.id
  display_name   = local.name
  egress_security_rules {
    protocol    = "all"
    destination = "0.0.0.0/0"
  }
  ingress_security_rules {
    protocol = "6"
    source   = var.ssh_source_cidr
    tcp_options {
      min = 22
      max = 22
    }
  }
  ingress_security_rules {
    protocol = "1"
    source   = "0.0.0.0/0"
    icmp_options {
      type = 3
      code = 4
    }
  }
}

resource "oci_core_subnet" "runner" {
  compartment_id    = var.compartment_ocid
  vcn_id            = oci_core_vcn.runner.id
  display_name      = local.name
  cidr_block        = "10.0.0.0/24"
  route_table_id    = oci_core_route_table.runner.id
  security_list_ids = [oci_core_security_list.runner.id]
}

resource "oci_core_instance" "runner" {
  compartment_id      = var.compartment_ocid
  availability_domain = data.oci_identity_availability_domains.all.availability_domains[0].name
  display_name        = local.name
  shape               = var.shape
  shape_config {
    ocpus         = local.size.ocpus
    memory_in_gbs = local.size.memory_in_gbs
  }
  source_details {
    source_type             = "image"
    source_id               = [for image in data.oci_core_images.ubuntu.images : image.id if image.compartment_id == null || image.compartment_id == ""][0]
    boot_volume_size_in_gbs = 50
  }
  create_vnic_details {
    subnet_id        = oci_core_subnet.runner.id
    assign_public_ip = true
  }
  metadata = {
    ssh_authorized_keys = var.ssh_public_key
    # The runner image, then cloud-init.sh byte for byte (its own first line is then a comment).
    user_data = base64encode("#!/usr/bin/env bash\nexport DISPAND_RUNNER_IMAGE='${var.runner_image}'\n${file("${path.module}/cloud-init.sh")}")
  }
  # A newer Ubuntu build, or another image or key, would replace the boot volume on a later apply, and
  # with it the runner's pairing and sign-ins: those change on the machine, never through the stack.
  lifecycle {
    ignore_changes = [metadata, source_details[0].source_id]
  }
}

output "ssh" {
  description = "Sign in with this, then pair the runner."
  value       = "ssh ubuntu@${oci_core_instance.runner.public_ip}"
}
