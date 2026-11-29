import { useMutation, useQuery } from "@tanstack/react-query";
import { ExternalLink, Loader2 } from "lucide-react";
import { RadioGroup } from "radix-ui";
import { useEffect, useState } from "react";
import type { TFunction } from "i18next";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { orpc } from "../../lib/api.ts";
import { CopyField, FormField } from "./parts.tsx";

/**
 * The setup targets of `deploy/runner/` at `ref`, the server's own commit (`main` for a build that
 * recorded none), so a later change to `main` never reaches what it sets up: each holds no secret
 * and no server address.
 */
const raw = (ref: string) => `https://raw.githubusercontent.com/polystartup/dispand/${ref}/deploy/runner`;
const docs = (ref: string) => `https://github.com/polystartup/dispand/blob/${ref}/deploy/runner`;
export const TARGETS = ["vm", "compose", "aws", "azure", "gcp", "oracle", "digitalocean", "linode", "images"] as const;
type Target = (typeof TARGETS)[number];

/**
 * The user data a cloud VM runs at first boot: `cloud-init.sh`, with the runner image to run. Linode's
 * form warns on a first line other than `#!/bin/…`.
 */
const userData = (RAW: string, image: string, bash = "/usr/bin/env bash") =>
  `#!${bash}\nset -euo pipefail\ncurl -fsSL ${RAW}/cloud-init.sh | DISPAND_RUNNER_IMAGE=${image} bash`;

/**
 * Creates a runner, shows how to set up a machine for it on each target, its single-use pairing
 * code and the command that pairs it there, then waits for it to come online (polling
 * `runners.list` every 2 s). Nothing it links to carries the code or this server's address.
 */
export function AddRunner({ onConnected, onCancel }: { onConnected: (runnerId: string) => void; onCancel: () => void }) {
  const { t } = useTranslation("harnesses");
  const [name, setName] = useState("");
  const [created, setCreated] = useState<{ runnerId: string; pairingCode: string; pairCommand: string; image: string; ref: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const createRunner = useMutation(orpc.runners.create.mutationOptions());

  async function create() {
    setError(null);
    try {
      setCreated(await createRunner.mutateAsync({ name }));
    } catch {
      setError(t("addRunner.createFailed"));
    }
  }

  if (created) {
    const { ref: gitRef, ...rest } = created;
    return <Setup {...rest} gitRef={gitRef} onConnected={onConnected} onCancel={onCancel} />;
  }
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void create();
      }}
    >
      <FormField label={t("addRunner.name")} htmlFor="runner-name" hint={t("addRunner.nameHint")}>
        {/* eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves into the sheet just opened */}
        <Input id="runner-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required autoFocus />
      </FormField>
      {error && (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={createRunner.isPending || !name.trim()}>
          {t("addRunner.create")}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t("addRunner.back")}
        </Button>
      </div>
    </form>
  );
}

/** A link out of Dispand: a new tab, and no Referer, so the provider never learns this server's address. */
function Out({ href, children, button }: { href: string; children: string; button?: boolean }) {
  const link = (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      referrerPolicy="no-referrer"
      className={button ? undefined : "inline-flex items-center gap-1 text-[14px] underline"}
    >
      {children}
      <ExternalLink size={button ? 15 : 13} aria-hidden />
    </a>
  );
  return button ? (
    <div>
      <Button asChild>{link}</Button>
    </div>
  ) : (
    <p>{link}</p>
  );
}

/** A part of a target's steps: a sentence, a value to copy, a link out (a deploy button where the provider has one), or a note. */
type Part = { text: string } | { label: string; value: string } | { link: string; href: string; button?: boolean } | { note: string };

/** How to set up a machine on `target`, with the runner image to run there. */
function targetParts(t: TFunction<"harnesses">, target: Target, image: string, ref: string): Part[] {
  const RAW = raw(ref);
  const imageField = { label: t("addRunner.image"), value: image };
  switch (target) {
    case "vm":
      return [
        { text: t("addRunner.vm.text") },
        { label: t("addRunner.vm.userData"), value: userData(RAW, image) },
        { label: t("addRunner.vm.command"), value: `curl -fsSL ${RAW}/cloud-init.sh | sudo env DISPAND_RUNNER_IMAGE=${image} bash` },
      ];
    case "compose":
      return [
        { text: t("addRunner.compose.text") },
        {
          label: t("addRunner.compose.commands"),
          value: `curl -fsSLO ${RAW}/compose/compose.yaml\nprintf 'DOCKER_GID=%s\\nDISPAND_RUNNER_IMAGE=%s\\n' "$(stat -c %g /var/run/docker.sock)" ${image} > .env\ndocker compose up -d`,
        },
        { note: t("addRunner.compose.desktop") },
      ];
    case "aws":
      return [
        { text: t("addRunner.aws.text") },
        imageField,
        { link: t("addRunner.aws.template"), href: `${RAW}/aws/runner.yaml` },
        {
          label: t("addRunner.aws.cli"),
          value: `curl -fsSLO ${RAW}/aws/runner.yaml && aws cloudformation create-stack --stack-name dispand-runner --template-body file://runner.yaml --parameters ParameterKey=KeyName,ParameterValue=<key pair> ParameterKey=SshCidr,ParameterValue=<address>/32 ParameterKey=RunnerImage,ParameterValue=${image}`,
        },
        { note: t("addRunner.aws.noButton") },
      ];
    case "azure":
      return [
        {
          link: t("addRunner.azure.deploy"),
          href: `https://portal.azure.com/#create/Microsoft.Template/uri/${encodeURIComponent(`${RAW}/azure/azuredeploy.json`)}`,
          button: true,
        },
        { text: t("addRunner.azure.text") },
        imageField,
      ];
    case "gcp":
      return [
        { link: t("addRunner.gcp.open"), href: "https://console.cloud.google.com/?cloudshell=true" },
        { text: t("addRunner.gcp.text") },
        {
          label: t("addRunner.gcp.commands"),
          value: `cat > user-data.sh <<'EOF'\n${userData(RAW, image)}\nEOF\ngcloud compute networks create dispand-runner --subnet-mode=auto &&\ngcloud compute firewall-rules create dispand-runner-ssh --network=dispand-runner --direction=INGRESS --action=ALLOW --rules=tcp:22 --source-ranges=<address>/32 --target-tags=dispand-runner &&\ngcloud compute instances create dispand-runner --zone=<zone> --machine-type=e2-medium --image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud --network=dispand-runner --tags=dispand-runner --no-service-account --no-scopes --shielded-secure-boot --metadata=block-project-ssh-keys=TRUE,ssh-keys='dispand:<your SSH public key>' --metadata-from-file=user-data=user-data.sh`,
        },
        { note: t("addRunner.gcp.noButton") },
      ];
    case "oracle":
      return [
        // Resource Manager takes the stack as a zip (main.tf, schema.yaml and cloud-init.sh of this commit), at a
        // GitHub URL of the form Oracle's own buttons use.
        {
          link: t("addRunner.oracle.deploy"),
          href: `https://cloud.oracle.com/resourcemanager/stacks/create?zipUrl=https://github.com/polystartup/dispand/raw/${ref}/deploy/runner/oracle/stack.zip`,
          button: true,
        },
        { text: t("addRunner.oracle.text") },
        imageField,
        {
          label: t("addRunner.oracle.cli"),
          value: `curl -fsSLO ${RAW}/oracle/stack.zip && stack="$(oci resource-manager stack create --compartment-id <compartment OCID> --config-source stack.zip --terraform-version 1.5.x --display-name dispand-runner --query data.id --raw-output --variables "{\\"tenancy_ocid\\": \\"<tenancy OCID>\\", \\"compartment_ocid\\": \\"<compartment OCID>\\", \\"region\\": \\"<region>\\", \\"ssh_public_key\\": \\"$(cat ~/.ssh/id_ed25519.pub)\\", \\"ssh_source_cidr\\": \\"<address>/32\\", \\"runner_image\\": \\"${image}\\"}")" && oci resource-manager job create-apply-job --stack-id "$stack" --execution-plan-strategy AUTO_APPROVED --wait-for-state SUCCEEDED --wait-for-state FAILED`,
        },
      ];
    case "digitalocean":
      return [
        { link: t("addRunner.digitalocean.open"), href: "https://cloud.digitalocean.com/droplets/new" },
        { text: t("addRunner.digitalocean.text") },
        { label: t("addRunner.digitalocean.userData"), value: userData(RAW, image) },
        {
          label: t("addRunner.digitalocean.cli"),
          value:
            "doctl compute droplet create dispand-runner --image ubuntu-24-04-x64 --size s-2vcpu-4gb --region <region> --ssh-keys <key id> --user-data-file user-data.sh --wait",
        },
        { note: t("addRunner.digitalocean.noButton") },
      ];
    case "linode":
      return [
        { link: t("addRunner.linode.open"), href: "https://cloud.linode.com/linodes/create" },
        { text: t("addRunner.linode.text") },
        { label: t("addRunner.linode.userData"), value: userData(RAW, image, "/bin/bash") },
        {
          label: t("addRunner.linode.cli"),
          value: `fw="$(linode-cli firewalls create --label dispand-runner --rules.inbound_policy DROP --rules.outbound_policy ACCEPT --rules.inbound '[{"label":"ssh","protocol":"TCP","ports":"22","addresses":{"ipv4":["<address>/32"]},"action":"ACCEPT"}]' --text --no-headers --format id)" && linode-cli linodes create --label dispand-runner --region <region> --type g6-standard-2 --image linode/ubuntu24.04 --authorized_keys "$(cat ~/.ssh/id_ed25519.pub)" --interface_generation linode --interfaces "[{\\"public\\":{},\\"default_route\\":{\\"ipv4\\":true,\\"ipv6\\":true},\\"firewall_id\\":$fw}]" --metadata.user_data "$(base64 < user-data.sh | tr -d '\\n')"`,
        },
        { note: t("addRunner.linode.noButton") },
      ];
    case "images":
      return [
        { link: t("addRunner.images.download"), href: "https://github.com/polystartup/dispand/releases/latest" },
        { text: t("addRunner.images.text") },
        {
          label: t("addRunner.images.userData"),
          value: `#cloud-config\nusers:\n  - name: dispand\n    sudo: ALL=(ALL) NOPASSWD:ALL\n    ssh_authorized_keys: ["<your SSH public key>"]\nwrite_files:\n  - path: /etc/dispand-runner/image\n    content: ${image}`,
        },
      ];
  }
}

/** Each target's README, beside the others in `deploy/runner/`. */
const README: Record<Target, string> = {
  vm: "README.md",
  compose: "compose/README.md",
  aws: "aws/README.md",
  azure: "azure/README.md",
  gcp: "gcp/README.md",
  oracle: "oracle/README.md",
  digitalocean: "digitalocean/README.md",
  linode: "linode/README.md",
  images: "images/README.md",
};

function TargetSteps({ target, image, gitRef }: { target: Target; image: string; gitRef: string }) {
  const { t } = useTranslation("harnesses");
  return (
    <div className="space-y-3">
      {targetParts(t, target, image, gitRef).map((part, i) =>
        "text" in part ? (
          <p key={i} className="text-[14px]">
            {part.text}
          </p>
        ) : "value" in part ? (
          <div key={i} className="space-y-1">
            <p aria-hidden className="text-[13px] font-medium text-muted">
              {part.label}
            </p>
            <CopyField label={part.label} value={part.value} />
          </div>
        ) : "link" in part ? (
          <Out key={i} href={part.href} button={part.button}>
            {part.link}
          </Out>
        ) : (
          <p key={i} className="text-[13px] text-muted">
            {part.note}
          </p>
        ),
      )}
      <Out href={`${docs(gitRef)}/${README[target]}`}>{t("addRunner.readme")}</Out>
    </div>
  );
}

function Setup(props: {
  runnerId: string;
  pairingCode: string;
  pairCommand: string;
  image: string;
  /** The commit of the setup files (`runners.create`'s `ref`). */
  gitRef: string;
  onConnected: (runnerId: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation("harnesses");
  const [target, setTarget] = useState<Target>("vm");
  const { data } = useQuery(orpc.runners.list.queryOptions({ refetchInterval: 2000 }));
  const online = data?.some((r) => r.id === props.runnerId && r.status === "online") ?? false;
  const { onConnected, runnerId } = props;
  useEffect(() => {
    if (online) onConnected(runnerId);
  }, [online, onConnected, runnerId]);

  return (
    <div className="space-y-5">
      <section className="space-y-3" aria-labelledby="runner-setup">
        <h3 id="runner-setup" className="text-[15px] font-medium">
          {t("addRunner.setUp")}
        </h3>
        <p className="text-[14px] text-muted">
          <Trans
            t={t}
            i18nKey="addRunner.imageText"
            values={{ image: props.image }}
            components={[<code className="break-all font-mono text-[12.5px] text-fg" />]}
          />
        </p>
        <RadioGroup.Root aria-label={t("addRunner.target")} value={target} onValueChange={(v) => setTarget(v as Target)} className="flex flex-wrap gap-2">
          {TARGETS.map((key) => (
            <RadioGroup.Item
              key={key}
              value={key}
              className="min-h-9 rounded-full border border-line px-3 text-[13.5px] text-muted hover:text-fg data-[state=checked]:border-primary data-[state=checked]:bg-soft data-[state=checked]:font-medium data-[state=checked]:text-fg"
            >
              {t(`addRunner.${key}.label`)}
            </RadioGroup.Item>
          ))}
        </RadioGroup.Root>
        <TargetSteps target={target} image={props.image} gitRef={props.gitRef} />
      </section>
      <section className="space-y-3" aria-labelledby="runner-pair">
        <h3 id="runner-pair" className="text-[15px] font-medium">
          {t("addRunner.pair")}
        </h3>
        <p className="text-[14px] text-muted">{t("addRunner.codeText")}</p>
        <CopyField label={t("addRunner.code")} value={props.pairingCode} />
        <p className="text-[14px] text-muted">{t("addRunner.pairText")}</p>
        {/* The VMs' login users aren't in the docker group; a Compose host's is. */}
        <CopyField label={t("addRunner.pairCommand")} value={target === "compose" ? props.pairCommand : `sudo ${props.pairCommand}`} />
        <p className="text-[14px] text-muted">{t("addRunner.modelKeyText")}</p>
        <CopyField
          label={t("addRunner.modelKey")}
          value={`${target === "compose" ? "" : "sudo "}docker exec -it dispand-runner dispand-runner model-key anthropic && ${target === "compose" ? "" : "sudo "}docker restart dispand-runner`}
        />
      </section>
      <p role="status" className="flex items-center gap-2 text-[14px] text-muted">
        <Loader2 size={15} className="animate-spin" aria-hidden />
        {t("addRunner.waiting")}
      </p>
      <Button type="button" variant="ghost" onClick={props.onCancel}>
        {t("addRunner.back")}
      </Button>
    </div>
  );
}
