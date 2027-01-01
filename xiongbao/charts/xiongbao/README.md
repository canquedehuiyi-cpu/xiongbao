# XiongBao Work on Kubernetes

Runs XiongBao Work on any Kubernetes cluster: EKS, GKE, AKS, or your own. One chart, five targets, and the
only difference between them is values.

Conversations, memory and history stay in the PostgreSQL this chart brings up (or the one you point
`database` at). [The vanilla install](#vanilla-install) below is XiongBao Work in three steps.

## Vanilla install

One person, from their own computer, on any cluster with a default StorageClass and amd64 nodes (the
XiongBao Work image is amd64 only). From a checkout of this repository:

**1. Write your model key into a file you keep and never commit.**

```sh
cat > xiongbao-secrets.yaml <<EOF
secrets:
  modelApiKey: "<your OpenAI API key>"
EOF
```

With an Anthropic key instead, write `anthropicApiKey: "<your Anthropic API key>"` in place of
`modelApiKey` and add `config.model.provider: anthropic`. Behind a model router, set
`config.model.openaiBaseUrl` or `config.model.anthropicBaseUrl` to it as well, and
`config.model.name` to the model the Bots should answer on, as the router names it (`BOT_MODEL`):
while the router lists that model it is the deployment's default, and people can still pick another
under the message box. Left empty, the default is the middle of the provider's current line (see
[the model list](../../docs/configuration.md#the-model-list)).

Nothing else is yours to make. On the first install the chart generates the key the credential vault
is encrypted with and the computer token into the Secret `xiongbao-secrets`, and the database password
into `xiongbao-postgresql`. Each is read back on every upgrade and kept on uninstall, beside the
database it belongs to.

To choose them yourself, add `secrets.keyEncryptionKey` (`openssl rand -base64 32`),
`secrets.computerToken` (`openssl rand -hex 32`) and `postgresql.auth.password` to the file. A value
given always wins, so give the same one on every upgrade. Anybody restoring a backup of this database
elsewhere needs the key too:
`kubectl -n xiongbao get secret xiongbao-secrets -o jsonpath='{.data.key-encryption-key}' | base64 -d`.

**2. Install.**

```sh
helm dependency build charts/xiongbao
helm install xiongbao charts/xiongbao \
  --namespace xiongbao --create-namespace \
  --values charts/xiongbao/ci/vanilla-values.yaml \
  --values xiongbao-secrets.yaml \
  --set config.extraEnv[0].name=XIONGBAO_RLS_ENFORCE \
  --set config.extraEnv[0].value=warn \
  --timeout 15m
```

The two `extraEnv` lines are the bundled database's price: it connects the API as the superuser
`postgres`, which row-level security does not bind, and the server refuses that in production unless
told otherwise. The chart refuses to render without them rather than leave the API crash-looping. See
[the RLS upgrade note](#coming-from-a-release-that-only-warned-the-server-now-refuses-a-superuser).

**3. Open it.**

```sh
kubectl -n xiongbao port-forward svc/xiongbao-server 3001:3001
```

Then open <http://127.0.0.1:3001>. You are its one administrator: `config.singleUser` admits whoever
reaches the server with no sign-in, which is why it is only ever reached through a port-forward on
your own computer, and why the chart refuses it with a public URL or an open LoadBalancer.

`ci/vanilla-values.yaml` is single-user mode, XiongBao Work's bundled database, and a placeholder for the
model key your file replaces. CI renders this install on every change.

**What happens, so a first install that takes a few minutes is not a surprise.** XiongBao Work's own
database comes up first. The `xiongbao-migrations-1` Job waits for the bundled PostgreSQL and migrates
it, and the server and the scheduled Jobs wait in their `wait-for-database` init container until that
database accepts their connection and holds every migration their image carries, so the server's
first boot is against a database that is ready rather than a stream of connection errors.
`kubectl -n xiongbao logs deploy/xiongbao-server -c wait-for-database` says what it is waiting for, and
`kubectl -n xiongbao get pods,jobs` shows it coming up. `--timeout 15m` gives a fresh cluster room to
pull every image; `--wait` works on a first install too.

**Routines run.** A Bot asked to do something on a schedule stores a routine, and the
`xiongbao-routines` CronJob fires whatever is due every five minutes. It proves itself to the server
with a secret the chart generates into `xiongbao-worker-secret` and keeps across upgrades, so there is
nothing to add to your file for it. See [The routines sweep](#the-routines-sweep).

The secrets can also live in a Secret of your own instead of a file: set `secrets.existingSecret` to
it, with the keys `model-api-key` (or `anthropic-api-key`, or both), `key-encryption-key` and
`computer-token`; and put the database password under `postgres-password` and set
`postgresql.auth.existingSecret` to the same Secret. `worker-shared-secret` is optional in it: put
one there only if something outside this chart fires routines too, and otherwise the chart generates
one.

## What a cluster needs first

Four things this chart assumes and does not create.

**An image the cluster can pull.** A release publishes `ghcr.io/canquedehuiyi-cpu/xiongbao:vX.Y.Z`
publicly, and that tag is what `image.tag` wants. It is built for **`linux/amd64` only**, so an
arm64 node group (Graviton on EKS, Tau T2A on GKE, Ampere on AKS) cannot run it: the pods sit in
`ImagePullBackOff`, which is the same thing a wrong tag or a missing pull secret looks like, so the
node pool being the wrong shape is the last thing anybody checks. Either run amd64 nodes, or build the image for the
architecture you have and push it somewhere the cluster can reach. Check before assuming:

```sh
docker manifest inspect ghcr.io/canquedehuiyi-cpu/xiongbao:v0.0.9 | grep architecture
```

**A model key.** Nothing else has to be acquired before the first install. Conversations, memory and
skills live in the PostgreSQL this chart brings up, or in the managed database you point `database`
at, so there is no platform project to create and no runtime key to mint.

**On kind, on an Apple Silicon Mac**, the node is arm64 and XiongBao Work's image is amd64 only;
everything else it renders is multi-arch. `kind load docker-image` prints `loading...` for it and the node then
silently drops the amd64 image, so the pod still cannot pull it. Import each one into the node's
containerd by platform instead, and Docker Desktop's Rosetta emulation runs it, slowly on the first
start, which the server's startup probe tolerates:

```sh
docker pull --platform linux/amd64 "$IMAGE"
docker save --platform linux/amd64 "$IMAGE" \
  | docker exec -i kind-control-plane ctr -n k8s.io images import --all-platforms --platform linux/amd64 -
```

**A default StorageClass**, or a named one. Both a Bot's computer and the bundled database ask for
a volume, and a fresh cluster often has no class marked default. See
[Check for a default StorageClass first](#check-for-a-default-storageclass-first), which is the
single most common reason a first install comes up with a pod stuck `Pending` and nothing saying
why.

**A database, and the Secret that names it**, unless you are using the bundled one. The chart reads
three URLs out of a Secret you make; it never writes your database credentials into a values file.
The migrations Job connects as the database **owner**; the API as `xiongbao_app`, which cannot
migrate; and the API also as `xiongbao_role_writer` (migration 0109), the only login allowed to write
identity roles. The API refuses to start without the last (`ROLE_WRITER_DATABASE_URL is required`).
After the first migration, give `xiongbao_app` and `xiongbao_role_writer` their own passwords as the
owner (`ALTER ROLE ... PASSWORD`); the ones the migrations leave are public or absent.

```sh
kubectl create namespace xiongbao
kubectl -n xiongbao create secret generic xiongbao-database \
  --from-literal=migration-database-url='postgresql://OWNER:OWNER_PASSWORD@HOST:5432/xiongbao?sslmode=require' \
  --from-literal=database-url='postgresql://xiongbao_app:PASSWORD@HOST:5432/xiongbao?sslmode=require' \
  --from-literal=role-writer-database-url='postgresql://xiongbao_role_writer:OTHER_PASSWORD@HOST:5432/xiongbao?sslmode=require'
```

Then `--set database.existingSecret=xiongbao-database`. The keys must be `migration-database-url`,
`database-url` and `role-writer-database-url`, or name different ones with
`database.migrationExistingSecretKey`, `database.existingSecretKey` and
`database.roleWriterExistingSecretKey` (or a separate Secret with `database.roleWriterExistingSecret`).
A Secret without `migration-database-url` still upgrades: the Job logs that it is migrating with
`database-url` as it used to, which only works if that URL is the owner's. With `database.url`
instead of a Secret, `database.migrationUrl` and `database.roleWriterUrl` are required too, and the
install is refused without them (`migrationUrl` only while `migrations.enabled`). Before migrating,
the Job checks that the owner's URL and the API's reach the same database (by name and server start
time) and fails if they do not; on a first install, before `xiongbao_app` has a password, it says it
could not check and migrates. See
[Your own database](#your-own-database-which-is-what-a-real-deployment-uses) for `sslmode` and the
migrating role's rights, both of which a managed database will otherwise fail on in a way that names
the wrong problem.

### A cluster from nothing, on EKS

The three above, as one config and two commands. `eksctl` creates `gp2` and does not mark it
default, and the provisioner it names is the in-tree one current Kubernetes no longer has, so the
StorageClass below is not optional.

```yaml
# cluster.yaml
apiVersion: eksctl.io/v1alpha5
kind: ClusterConfig
metadata: { name: xiongbao, region: us-east-2, version: "1.34" }
iam: { withOIDC: true }
addons:
  - name: vpc-cni
  - name: coredns
  - name: kube-proxy
  - name: metrics-server
  # Last to be created, because it needs the OIDC provider that needs the control plane. Let it
  # finish; creating the same addon by hand while this is running fails the cluster create.
  - name: aws-ebs-csi-driver
    wellKnownPolicies: { ebsCSIController: true }
managedNodeGroups:
  - name: workers
    # amd64: the published image has no arm64 variant. See the image note above.
    instanceType: t3.large
    # Three, not two: the vanilla install requests more CPU than two t3.large have. See below.
    desiredCapacity: 3
    minSize: 3
    maxSize: 4
    volumeSize: 60
    volumeType: gp3
    # A Bot has a shell, and a shell reaches whatever its pod reaches. These two put the node's
    # own IAM role out of that reach. See below.
    disableIMDSv1: true
    disablePodIMDS: true
```

**Why three nodes.** The scheduler places a pod by what it requests, not by what it uses: sum
`resources.requests.cpu` over the Deployments and StatefulSets in
`helm template xiongbao charts/xiongbao -f charts/xiongbao/ci/vanilla-values.yaml`, times their
replicas (the shared computer alone asks for 500m), and add what the install Jobs take while they
run. A t3.large leaves about 1.93 vCPU allocatable, and EKS's own pods (the VPC CNI, kube-proxy, CoreDNS,
metrics-server and the EBS CSI driver) take several hundred millicores of that, so two nodes come
out a few hundred millicores short. Nothing errors: both nodes fill to 90% or more of their
allocatable CPU in requests, and the last pod to be scheduled, usually `xiongbao-computer-0`, stays
`Pending` with `0/2 nodes are available: 2 Insufficient cpu` in `kubectl -n xiongbao describe pod`.
`maxSize` does not rescue it, because this recipe installs no cluster autoscaler, so nothing ever
adds the third node by itself. A smaller cluster that shows that event needs another node,
`eksctl scale nodegroup --cluster xiongbao --name workers --nodes 3`, or a larger instance type.

**Why the two IMDS lines.** A node's instance metadata service, at 169.254.169.254, hands out that
node's IAM role to anything that asks from the node. A Bot's computer is a pod on that node running
commands a model chose, so `curl` against that address is one `run_command` away, and no rule in
XiongBao Work's own policy engine is consulted: the engine decides browser navigation and tool calls, and
the shell reaches the network directly.

`disablePodIMDS` sets the hop limit to 1, so a packet from a pod, which has one more hop to make
than one from the node itself, no longer arrives. That hop limit applies to the IMDSv2 token PUT,
and IMDSv1 is a bare GET with no PUT to limit, so the hop limit only means anything once a token is
mandatory. It already is: eksctl documents `disableIMDSv1` as defaulting to true, and sets
`httpTokens: required` for either flag. `disableIMDSv1: true` is written out here to state that
rather than to change it, since a reader deciding whether this recipe is safe should not have to
know an upstream default. Note this covers pods on the cluster network; a pod running with
`hostNetwork: true` is on the node and still reaches the address.

**What the hop limit costs.** The EBS CSI driver reads EC2 instance metadata from IMDS, and its own
FAQ asks for "the hop limit for IMDSv2 responses ... set to 2 or greater" in a containerized
environment like EKS. A hop limit of 1 also rules out `MutableCSINodeAllocatableCount`, whose
documented prerequisites are that the driver "must be using IMDS Metadata" and that IMDS be its only
enabled or preferred metadata source. Drop these two lines if your cluster needs either, and lean on
the NetworkPolicy below instead.

Two things eksctl will refuse rather than warn about, both worth knowing before the next edit to
this file: `disablePodIMDS` cannot be combined with `iam.withAddonPolicies` on the same node group,
and neither field may be set on a node group that supplies its own `launchTemplate`.

The NetworkPolicy below also excepts `169.254.0.0/16`, and is the better control where it is
enforced. It is off by default and does nothing on EKS until the VPC CNI is told to enforce it, so
these two lines are what holds in the configuration a cluster actually starts in. Nothing in XiongBao Work
wants pod-level IMDS either way: the chart reaches AWS through IRSA, which is a ServiceAccount
annotation and a projected token rather than the node's role.

```sh
eksctl create cluster -f cluster.yaml

kubectl apply -f - <<'EOF'
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: gp3
  annotations: { storageclass.kubernetes.io/is-default-class: "true" }
provisioner: ebs.csi.aws.com
volumeBindingMode: WaitForFirstConsumer
allowVolumeExpansion: true
parameters: { type: gp3 }
EOF
```

The database goes in the same VPC, in the private subnets, with a security group admitting 5432
from the cluster's own security group. `aws eks describe-cluster` names both. Keep it
`--no-publicly-accessible`: the only thing that needs to reach it is in the cluster.

## Install

[The vanilla install](#vanilla-install) above is the shortest thing that works. Everything below adds
to it: sign-in for a team, your own database, a cloud's features.

For a team rather than one person, configure an identity provider instead of `config.singleUser`:
`config.auth` in `values.yaml`, with its client secret under `secrets`, `secrets.betterAuthSecret`,
`config.publicUrl` and `config.initialAdminEmails`.

The bundled database needs no role-writer setup: the chart keeps a random password for
`xiongbao_role_writer` in its own `<release>-xiongbao-database-roles` Secret (read back on upgrade, so
it stays the same), the migrations Job sets it on the role as the owner after migrating, and the API
gets `ROLE_WRITER_DATABASE_URL` with it. The API pods carry a `checksum/role-writer` annotation, so a
changed password rolls them rather than leaving them on the old one.

**GitOps (Argo CD, Flux, `helm template`): set the password yourself.** A render without cluster
access cannot read the Secret back, so it generates a new password on every sync, and every sync then
re-sets the role and rolls the API. Set `database.roleWriterPassword` (letters and digits, at least
16: `openssl rand -hex 24`), or name a Secret you manage with `database.roleWriterPasswordExistingSecret`
(key `role-writer-password`, or `database.roleWriterPasswordExistingSecretKey`); the chart then
writes none of its own.

The two `extraEnv` lines are the bundled database's price: it connects the API as the superuser
`postgres`, which row-level security does not bind, and the server refuses that in production unless
told otherwise. The chart refuses to render without them rather than leave the API crash-looping. See
[the RLS upgrade note](#coming-from-a-release-that-only-warned-the-server-now-refuses-a-superuser).

`secrets.keyEncryptionKey` encrypts the credential vault. With the bundled database the chart
generates it; with a database of your own it is required, because that database outlives the
namespace and a generated key would not: generate it once, keep it, and do not put it in a file
anybody commits. The chart marks the Secret it creates `helm.sh/resource-policy: keep`, so an
uninstall does not take the key that every stored credential was encrypted with.

### Pin the image by digest

A tag can be moved; a digest cannot. Each release's `container-images.json` names the digest CI
tested, and `image.digest` deploys exactly that:

```sh
gh release download v0.2.0 --pattern container-images.json
helm upgrade --install xiongbao charts/xiongbao ... \
  --set image.tag=v0.2.0 \
  --set-string image.digest="$(jq -er '(.ghcr // .images.xiongbao).reference | split("@")[1]' container-images.json)"
```

The image becomes `repository:tag@digest`, so the tag stays readable and the digest decides what is
pulled. Anything other than `sha256:` and 64 hex characters is refused at install.

### Your own tenant package

The tenant package is a directory (`config.tenantPackageDir`, `/app/examples/fintech` by default).
To run your own without building an image, put its files in a ConfigMap and mount it with
`config.extraVolumes` and `config.extraVolumeMounts`. They reach the server and the routines and
computer-culler CronJobs, the pods that load the package, so the package is the same wherever it is
read:

```yaml
config:
  tenantPackageDir: /tenant
  extraVolumes:
    - name: tenant
      configMap: { name: my-tenant-package }
  extraVolumeMounts:
    - name: tenant
      mountPath: /tenant
      readOnly: true
```

A ConfigMap is flat, so a package that uses `agents/` needs `items` with `path: agents/<file>.yaml`,
or keeps its coworkers in `agents.yaml`.

## What the defaults assume

**A plain cluster with no cloud features.** The cluster's own default StorageClass, no RuntimeClass,
a plain Kubernetes Secret, an Ingress. There is no cloud branching anywhere in the templates and
there should never be. A deployment on a managed cluster turns things on; a self-hosted one changes
nothing and still works.

One replica by default, for now. Horizontal is the point, and the claims and dedupe behind a task
card already hold across replicas, but whether a turn is running on a thread is still one process's
word: the runner's thread store, the Stop button and the delivery checker's idle check each see only
their own replica. With two, a nudge can take a card's round from a turn running on the other one,
and Stop reaches only the replica holding the turn. `server.replicaCount` above 1 still installs;
it waits on a cross-replica "running" signal to be safe.

**No browser in the API pod.** The image runs a Bot's computer beside the API so that one container
works on its own. A replica must not carry one: a browser is a few hundred megabytes holding one
Bot's logins, so scaling the API would scale those with it. `server.embeddedComputer` is off here,
and asking for it with more than one replica is refused at install time.

## Your own database, which is what a real deployment uses

```sh
--set postgresql.enabled=false \
--set database.existingSecret=xiongbao-database   # keys: migration-database-url, database-url, role-writer-database-url
```

`postgresql.enabled` is **off by default and not production-grade**. A database on a pod goes away
when the pod does: a rollout, a node drain or an eviction is a restart, and while the volume survives,
nothing about that shape gives you backups, failover or point-in-time recovery. It is there so
somebody can try XiongBao Work in one command.

Point it at RDS, Cloud SQL, Azure Database or your own server, and keep the URL in a Secret rather
than in a values file. Setting both a bundled database and a URL is refused, rather than one of them
silently winning.

**Put `?sslmode=require` on the URL.** Every managed database refuses an unencrypted connection:
RDS has `rds.force_ssl` on by default, and Cloud SQL and Azure Database do the same. Without it the
migration fails with `no pg_hba.conf entry for host ... no encryption`, which names the host and the
user and not the actual problem.

The server accepts `disable`, `require` and `verify-full` (with `sslrootcert=/path/to/ca.pem`, or
the system roots without it). `require` encrypts and checks nothing, as libpq's does. `verify-full`
needs Bun 1.4 or later, because Bun 1.3 connects whatever certificate it is shown, so the server
refuses it on 1.3 rather than appear to check. `verify-ca`, `prefer` and `allow` are refused: Bun
can neither check the authority without the host name nor fall back between TLS and plain.

**The migrating role has to be able to create roles.** The first migration, the baseline, creates the
two roles the server connects as (`xiongbao_app`, `xiongbao_role_writer`) and grants them their rights:
`GRANT rds_superuser` on RDS, `cloudsqlsuperuser` on Cloud SQL, `azure_pg_admin` on Azure Database, or
`CREATEROLE` on your own server. No extension is needed. Migrate with the same role every time: the
default privileges that give the application its rights on tables created later belong to it.

## The five targets

`ci/` holds a values file per target, and each is the shortest thing that expresses what is different
about that cluster:

| File | What it shows |
| --- | --- |
| `self-hosted-values.yaml` | Nothing turned on. If this file needs to grow, a default is wrong. |
| `eks-values.yaml` | IRSA, Secrets Manager, ALB, zone spread, autoscaling. |
| `eks-sandbox-values.yaml` | The same, with a computer for each person rather than one shared browser. `shared` and `sandbox` render a different Deployment, different RBAC and a different pod template, so a target that renders only one checks half the chart. |
| `gke-values.yaml` | Workload Identity, Secret Manager, Gateway API instead of an Ingress. |
| `aks-values.yaml` | Workload identity, Key Vault, the AKS web app routing class. |

Render any of them without a cluster:

```sh
helm template xiongbao charts/xiongbao -f charts/xiongbao/ci/eks-values.yaml
```

### Identity, in one map

IRSA on EKS, Workload Identity on GKE and workload identity on AKS are all annotations on a
ServiceAccount, so `serviceAccount.annotations` covers all three and the chart needs no idea which
cloud it is on.

### Secrets, without a vendor

A plain Kubernetes Secret is the default, because that is what a self-hosted cluster has. Setting
`externalSecrets.enabled` turns the same keys into an ExternalSecret against whatever store the
cluster has, so Secrets Manager, Secret Manager and Key Vault are a values block rather than three
code paths. For an Anthropic key, name `anthropic-api-key` in `externalSecrets.data`, beside
`model-api-key` for OpenAI.

### An ACM certificate for the ALB, and the CAA record it needs

`eks-values.yaml` serves the Ingress through the AWS Load Balancer Controller, and HTTPS on that ALB
means a certificate from ACM. If your domain has CAA records and none of them lists `amazon.com`,
ACM is not allowed to issue one, and the failure surfaces two steps later as the wrong problem. A
domain on Cloudflare is the usual way to have such records without having written them: once a zone
has any CAA record, Universal SSL adds records for its own authorities (DigiCert, Let's Encrypt,
Sectigo, Google Trust Services, SSL.com, Comodo) beside it, and not for Amazon.

The certificate fails with `FailureReason` `CAA_ERROR`, yet `aws acm wait certificate-validated`
still returns success, because it waits on the DNS validation of the domain and that part passed.
The controller then tries to put the certificate on a listener and reports `UnsupportedCertificate:
The certificate ... must have a fully-qualified domain name, a supported signature, and a supported
key size`, which sends you looking at the key and the name rather than at DNS. Check the status, not
the waiter, and check what CAA says:

```sh
aws acm describe-certificate --certificate-arn "$CERT_ARN" --query Certificate.Status  # ISSUED
dig +short CAA example.com
```

The fix is a CAA record `0 issue "amazon.com"`, then a new certificate request. Put it on the apex,
where it covers every name below it and stays for renewals. Putting it only on the host works for
the first issuance, but a CNAME cannot share its name with any other record, so the host's CAA has
to be removed before the host's CNAME to the ALB is created, and ACM's automatic renewal then meets
the apex's records again and fails the same way.

### Check for a default StorageClass first

A fresh EKS cluster very often has none. `eksctl` creates `gp2`, which is not marked default and uses
the in-tree `kubernetes.io/aws-ebs` provisioner that current Kubernetes no longer has. A volume asking
for "the default" then never binds, the computer sits `Pending`, and nothing says why. One line tells
you:

```sh
kubectl get sc
```

Either create a default class backed by `ebs.csi.aws.com`, or set `computers.persistence.storageClass`
and `postgresql.primary.persistence.storageClass` to one that exists. `ci/eks-values.yaml` does the
second.

`volumeBindingMode: WaitForFirstConsumer` matters on every cloud: without it the volume is created in
a zone chosen before the pod is scheduled, and pods stick unschedulable with a node-affinity conflict.
That only happens in multi-zone clusters, so it passes every single-zone test.

### Storage has gravity

The API tier holds nothing on disk. When per-Bot computers arrive they will, and the ordinary block
volume on all three clouds is **zonal**: once provisioned, every pod referencing it is scheduled into
that zone, so a Bot's computer is pinned to a zone for as long as its profile exists. That is
acceptable and worth stating rather than discovering. `storageClass` stays empty by default, meaning
the cluster's default class, because naming `gp3` or `pd-balanced` here is how a chart stops
installing on somebody's bare-metal cluster.

## Refused at install, not in a crash loop

The chart fails the install, naming the value to change, when: there is no database or two of them;
the bundled database's `postgres` superuser is used with no `XIONGBAO_RLS_ENFORCE` in `config.extraEnv`;
nobody could sign in or nobody would be an administrator; an identity provider is configured without
`secrets.betterAuthSecret` or `config.publicUrl`; `singleUser` is combined with a public URL or a
public LoadBalancer; `secrets.keyEncryptionKey` is not a base64 32-byte value, or is the public example key; with a
database of your own, there is no `secrets.keyEncryptionKey` or no `secrets.computerToken`;
`computers.mode` is `external` with no `computers.url`, or `sandbox` on a cluster with no Sandbox
CRD; both an Ingress and an HTTPRoute are enabled; both `externalSecrets` and an existing Secret are
named; an external `database.url` is given without `database.roleWriterUrl` or without
`database.migrationUrl`; a Bot endpoint is named with no token to call it with; a browser is asked
for inside more than one API replica; `networkPolicy.enabled` is set with an external database and no
`networkPolicy.extraEgress`, or with `computers.mode: sandbox` and no
`networkPolicy.kubernetesApiCidr`; a computer proxy is named that the network policy blocks, or
`computers.egressProxy` is turned on with policies and no `networkPolicy.computerExtraEgress`, or with
no `secrets.egressProxyUrl` where this chart writes the Secret; `config.model.provider` is anything
but `openai` or `anthropic`. Not on this list, because the chart
generates them wherever nobody else holds one: the routines worker's secret (see
[The routines sweep](#the-routines-sweep)), and, with the bundled database, the key encryption key,
the computer token and the database password.

## Your own Bot

XiongBao Work is a shell for somebody else's agent, and `config.managedAgent.url` is where that agent goes:
an AG-UI endpoint the server pod can reach, so a Service in this cluster rather than localhost.

```yaml
config:
  managedAgent:
    url: http://my-agent.my-namespace:8000/ag-ui
secrets:
  managedAgentToken: <a long random value>
```

The token travels on every call and is required whenever a url is set. With an existing Secret or an
external store, the key is `managed-agent-token`.

Left empty, this deployment has the Bots its tenant package declares as built-in, and a coworker
somebody creates in the app without an endpoint runs here on its role description. A package entry
pointing at an endpoint that resolves to nothing is dropped rather than registered as a coworker
nobody can talk to.

## Memory and background research

Both are on by default: when a person talks to one of their Bots in a conversation with that Bot
alone, XiongBao Work switches on read-only background research by that Bot, and from any turn by a Bot it
makes each app the person connected in their own account a memory source for it (not on a Team Bot
somebody else published, where their accounts need consent). A person who turns either off, or
removes it, keeps it that way, through a Bot reset too.
`config.memory.sourceDefaults: false` and `config.memory.researchDefaults: false` stop new defaults
for the whole deployment.
## Slack, Teams, text messages, push, SCIM, inbound email and OpenTelemetry

Each is off until its values are set, and each is the same setting [docs/configuration.md](../../docs/configuration.md)
describes for a `.env`. Secrets go under `secrets`; with an existing Secret or an external store, use
the key in the last column.

| Feature                          | Switch                                            | Plain values                                              | Secret key                                                     |
| -------------------------------- | ------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------- |
| Slack and Teams, through OpenTag | `config.opentag.enabled`                          | `url`, `botIconUrlTemplate`                               | `opentag-shared-secret` (required, 32+ characters)             |
| Text messages, through Twilio    | `config.sms.enabled`                              | `accountSid`, `verifyServiceSid`, `fromNumber` (all three) | `twilio-auth-token` (required)                                 |
| Push and native-app sign-in      | `config.push.projectId` (the EAS project UUID)    |                                                           | `expo-access-token` (optional)                                 |
| Where Twilio calls back          | `config.deliveryPublicUrl`                        | defaults to `config.publicUrl`                            |                                                                |
| SCIM provisioning                | `config.scim.enabled`                             | `connectionId`, `signInProvider`                          | `scim-bearer-token` (required), `scim-bearer-token-next` (optional) |
| Inbound email triggers           | `config.inboundEmail.domain` and `snsTopicArns`   | both needed, or the route is not mounted                  |                                                                |
| OpenTelemetry export             | `config.otel.endpoint` or `logsEndpoint`          | `serviceName`, `paused`                                   | `otel-logs-headers`, `otel-headers` (optional)                 |
| Composio app catalogue           | `secrets.composioApiKey` (the key is the switch)  |                                                           | `composio-api-key` (server only; see [Composio](../../docs/plugins/composio.md)) |

```yaml
config:
  opentag:
    enabled: true
    url: https://opentag.example.com
  scim:
    enabled: true
secrets:
  opentagSharedSecret: <openssl rand -hex 32>
  scimBearerToken: <openssl rand -hex 32>
```

The install refuses what the server would refuse at boot: a switch with no secret behind it (or, on
`externalSecrets`, no key named for it), an OpenTag secret under 32 characters, an OpenTag URL or icon
with the pairing off, an OpenTag URL that is not http(s) or an icon that is not https, a partial set
of Twilio settings, a push project id that is not a UUID, and a `deliveryPublicUrl` that is not
http(s). With `networkPolicy.enabled`, a collector inside the cluster has to be named in
`networkPolicy.extraEgress`; the providers themselves are reached on 443.

## Upgrading the server without the computers

`computers.mode: shared` runs one computer for every person's Bots, and on that shape the
transcript's kept screenshots need the computer image to be as new as the server's. A screenshot
only says which page it is of on a computer built after that field was added, and on a shared
computer a picture that cannot be told apart from another Bot's is refused rather than filed under
the wrong turn. The conversation still names the page it opened; it just does not show it, and the
server log says why each time.

With `computers.mode: sandbox`, each person has a computer of their own, there is nobody to race
with, and this does not arise. `external` is one computer somebody else runs, so it is the shared
case.

## A computer for each Bot

`computers.mode` decides how a Bot gets a browser:

| Mode | What it does | Needs |
| --- | --- | --- |
| `shared` | One computer for every person's Bots, run by this chart. | Nothing. |
| `sandbox` | A computer per person (and one per isolated Bot), suspended when idle and resumed with its logins intact. | The `agent-sandbox` controller in the cluster. |
| `external` | Neither; `computers.url` points at one computer somebody else runs, which every person's Bots share. | Nothing. |

`shared` is what a first install should use. Each person keeps their own browser profile and folder
for each Bot on it, so logins are not shared between people or Bots. What it cannot keep apart is a
command: every Bot's shell runs in the one container and can read another's files, which is stated
on the fleet page rather than hidden. `sandbox` gives each person a computer of their own.

`sandbox` uses `kubernetes-sigs/agent-sandbox`, whose `Sandbox` CRD is built for exactly this
workload: an isolated, stateful, singleton pod with a stable identity and persistent storage.
Suspending is `operatingMode: Suspended`, which terminates the pod and keeps the volumes.

**That controller is not installed by this chart, and the chart refuses to install without it.**
The check reads the cluster, so it is a real answer rather than a value somebody has to remember:

```sh
kubectl apply --server-side -f \
  https://github.com/kubernetes-sigs/agent-sandbox/releases/download/v0.5.6/sandbox-with-extensions.yaml
```

Without that refusal the install succeeds, every pod is healthy, and the deployment looks finished
until the first Bot asks for a browser and the API server answers 404. Rendering offline? Pass
`--api-versions agents.x-k8s.io/v1beta1/Sandbox`.

**What decides that a computer is idle** is the audit trail, not the browser. Asking the browser
would wake it, so every computer anything asked about would come back up and the bill would never
fall. That is the known, invisible way to lose scale-to-zero: everything works, nothing suspends.

**A CronJob does the suspending, not a timer in the API.** Every replica would fire its own timer and
each would decide independently to suspend the same computer. The work is claimed and leased out of
PostgreSQL with `select ... for update skip locked`, so whichever pod runs the sweep takes what
nobody else holds, and one that dies mid-suspend hands its work back when the lease expires. The
decision is re-checked at the moment of acting, because somebody may have come back in between.

### The routines sweep

A second CronJob shares that same mechanism for a different job: it fires the standing instructions
a Bot was asked to carry out on a schedule, every five minutes (`routines.schedule`). It is on by
default (`routines.enabled`), because every Bot can be asked for a routine, and without the sweep a
routine is stored, scheduled and shown with a next run time, and never runs. A server outside Kubernetes
looks for due routines itself; the chart turns that off (`XIONGBAO_ROUTINE_SWEEP=off`), so that
`routines.enabled` and `routines.suspend` decide. Upgrade the chart together with the image: a chart from
before that setting does not pass it, and a newer image under it fires due routines whatever those two say.

The sweep hands each firing to the API server, and a shared secret, `WORKER_SHARED_SECRET`, is what
tells the server the request came from the worker rather than an arbitrary caller. Both pods read it
from one Secret, and nobody has to make it. The chart uses, in this order:

1. `worker-shared-secret` from your store, when `externalSecrets.data` names it, or from
   `secrets.existingSecret`, when that Secret holds it (looked up at install and upgrade);
2. `secrets.workerSharedSecret`;
3. otherwise a random value it generates once into `<release>-worker-secret` and reads back on every
   upgrade.

Set one yourself when something outside this chart fires routines too, or when the chart is rendered
by a tool that cannot read the cluster, such as Argo CD's `helm template`: there a generated value
changes on every render, while the server keeps the one it started with. Set `routines.enabled: false`
to have no sweep. See [docs/routines.md](../../docs/routines.md).

### The staged-attachment sweep

A third CronJob is the only one of the three that **deletes data**, and it is on by default:
`attachments.culler` sweeps staged attachments that were never sent. A file uploaded into the
composer is stored the moment it is pasted or dropped, before anybody presses send — so closing the
tab, or changing your mind, leaves bytes in the database that no message will ever point at. The
sweep removes those, hourly (`attachments.culler.schedule`), once they are older than
`attachments.culler.olderThanHours` — **24 hours by default**.

It is on by default because it needs nothing but the database that every deployment already has,
and because the alternative is a table of blobs that only grows. What
it will never remove is an attachment that was sent: those are stamped when the message they ride on
goes out, and the sweep asks only for unstamped rows. The window matters, though — a person who
uploads a file, leaves it in the composer overnight and comes back to send it will find it gone.
Raise `olderThanHours` if that is your deployment's shape, or set `attachments.culler.enabled:
false` to keep every staged row for ever and reclaim them some other way.

## NetworkPolicy, and whether your cluster enforces one

Off by default, because a NetworkPolicy on a cluster whose CNI does not enforce one is a resource
that silently does nothing, and on a cluster that does enforce one a wrong rule is an outage.

**On EKS it does nothing unless you turn it on.** The VPC CNI ships with
`--enable-network-policy=false`, so the policy installs, looks right, and is never applied. Check
before trusting it:

```sh
kubectl -n kube-system get ds aws-node -o yaml | grep enable-network-policy
```

The egress rules allow DNS, a Bot's computer on 4100, the API server when computers are Sandboxes,
and the bundled database. **A managed database is an address this chart cannot know**, so turning
the policy on with an external database and no `networkPolicy.extraEgress` is refused: on an
enforcing cluster it would fence the API off from its own database, which reads as the database
being down.

**`computers.mode: sandbox` now also requires `networkPolicy.kubernetesApiCidr`.** Two of these
policies carry a rule for the Kubernetes API server, which is where a per-Bot computer is asked for,
and the service range it answers on belongs to the cluster rather than to this release:

```sh
kubectl get svc kubernetes -o jsonpath='{.spec.clusterIP}'   # then name the range it sits in
```

Usually `172.20.0.0/16` on EKS and `10.96.0.0/12` on GKE and kubeadm. Leaving it empty used to be
allowed and meant "unscoped", which was not a looser version of the rule but the absence of one: an
egress rule with ports and no destination matches everything in Kubernetes, so the default handed
out 443 and 6443 to the private ranges the policy beside it goes to the trouble of excepting — and
on the computer culler, whose only other egress is DNS and the database, it was that pod's entire
reach. If your release has `networkPolicy.enabled` and `computers.mode: sandbox`, the next
`helm upgrade` stops with a message naming this value. Nothing in the cluster changes when it does;
set the range and run it again, and the policy is narrow for the first time.

A Bot's computer is allowed 80 and 443 to public addresses and nothing else, which is what stops a
browser reaching the cluster, the database, or the cloud's credential endpoint. That last one is
worth closing at the node as well, because this policy is off until somebody turns it on: see
`disablePodIMDS` in the EKS cluster config above. A per-Bot egress
proxy is therefore two settings rather than one: the variable that names it, and the rule that lets
the computer reach it.

```yaml
computers:
  extraEnv:
    - name: EGRESS_PROXY_DEFAULT
      value: http://proxy.internal:3128
    - name: EGRESS_PROXY_SALES_BOT
      value: http://sales.proxy.internal:3128
networkPolicy:
  computerExtraEgress:
    - to:
        - ipBlock:
            cidr: 10.4.0.0/16
      ports:
        - port: 3128
          protocol: TCP
```

`EGRESS_PROXY_DEFAULT` covers every Bot and `EGRESS_PROXY_<BOT>` names one, with the Bot's id
upper-cased and anything unusual replaced. Naming a proxy the policy provably blocks is refused at
install rather than found as a browser that fails on every page.

## Getting past bot checks

Sites behind Cloudflare decide per request whether to challenge. Three settings change what a Bot's
browser looks like to them, and the handoff (the Bot asks, a person takes control, solves the check
and hands back) is the designed fallback when they are not enough. The full explanation is in
[docs/configuration.md](../../docs/configuration.md#getting-past-bot-checks).

**Headed Chromium, on by default.** `computers.browserMode: headed` runs full Chromium on the pod's
own Xvfb, in `shared` and `sandbox` mode alike, behind the same live screen. `headless` is still
there and uses less memory; it is the browser bot checks are best at spotting.

**Web Bot Auth, off unless `config.webBotAuth: "on"`.** Every request a Bot's browser sends is
then signed as coming from this deployment, and the key is published at
`<publicUrl>/.well-known/http-message-signatures-directory`. It announces the deployment's URL to
every site a Bot visits, and it needs an https `config.publicUrl` that Cloudflare can reach, so a
private deployment leaves it off. The key is derived from `secrets.keyEncryptionKey`; `secrets.webBotAuthKey`
(an Ed25519 private JWK, key `web-bot-auth-key` in a Secret of your own) replaces it. It earns
nothing until the deployment is registered with Cloudflare, once, by hand:

1. `curl -i https://<publicUrl>/.well-known/http-message-signatures-directory` answers `200` with
   `Signature` and `Signature-Input` headers.
2. In the Cloudflare dashboard: **Manage Account** > **Configurations** > **Bot Submission Form**.
3. **Verification Method**: **Request Signature**. **Validation Instructions**: the directory URL.
   Submit, and follow it under **BotBase** > **Submission history**.

**A residential or ISP proxy, off by default and the operator's choice.** The Bots' traffic then
leaves from an address a consumer ISP owns, so sites see what looks like a person at home rather than
a datacenter. The credentialed URL is a secret:

```yaml
computers:
  egressProxy:
    enabled: true
    # existingSecret: residential-proxy      # else the chart writes secrets.egressProxyUrl
    # existingSecretKey: egress-proxy-url
networkPolicy:
  computerExtraEgress:
    - to:
        - ipBlock:
            cidr: 0.0.0.0/0
      ports:
        - port: 8000
          protocol: TCP
```

It reaches every computer as `EGRESS_PROXY_DEFAULT`, behind the egress filter, so the network
policy still decides what a Bot may reach. Turning it on with `networkPolicy.enabled` and no
`computerExtraEgress`, or with no URL where this chart holds the Secret, is refused at install.

## Upgrades

### Coming from a release before v0.2.17 with the bundled database: keep its name

`postgresql.auth.database` now defaults to `xiongbao`. PostgreSQL reads it once, when the volume is
empty, and never changes the database's name afterwards, so a release installed before v0.2.17 still has its
database under the former default. Keep that name, in your values file, for this and every later
upgrade:

```sh
# the name the bundled database was created with
kubectl -n <namespace> get statefulset <release>-postgresql \
  -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="POSTGRES_DATABASE")].value}'

helm upgrade <release> ... --set postgresql.auth.database=<that name>
```

`helm upgrade` refuses to render when the value differs from the name the database's StatefulSet was
created with, and names it. `helm template` cannot look (and neither can a tool that renders with it,
such as Argo CD), so there the pre-upgrade migrations Job fails instead, connecting to a database that
does not exist; nothing is changed, and setting the value and syncing again goes through.

The first start of v0.2.17 also checks the database's structure and takes it onto the migration
baseline (see the CHANGELOG); an external database is checked the same way.

### Coworkers now act on the tenant's own machine by default (`config.tenantRuntime`)

`config.tenantRuntime` defaults to `device` and is always rendered as `TENANT_RUNTIME`. A coworker's
actions go to the tenant's paired machine over the runner's outbound websocket; an action for a
tenant with no paired machine is refused, never run in the cluster. Releases before this one left the
variable unset, and the server then used the cluster's own computer (`cloud`). An upgrade with
`--reuse-values` therefore switches an existing release to `device`. To keep the old behaviour, set
`--set config.tenantRuntime=cloud`. Any other value fails the render. The API logs one
`{"type":"tenant-runtime", …}` line at boot naming the runtime and why.

### Coming from a release that only warned: the server now refuses a superuser

Unset, `XIONGBAO_RLS_ENFORCE` used to mean `warn`. It now means `refuse` under this chart's
`NODE_ENV=production`: an API whose `DATABASE_URL` names a superuser or a `BYPASSRLS` role exits at
boot with `{"type":"rls-not-enforced", …}`, because PostgreSQL applies no row-level security to
either and tenant isolation would rest on the application alone.

- **Bundled database** (`postgresql.enabled`): it is `postgres`, a superuser, so the chart refuses to
  render until `config.extraEnv` names `XIONGBAO_RLS_ENFORCE`. `--reuse-values` does not add it; pass
  `--set config.extraEnv[0].name=XIONGBAO_RLS_ENFORCE --set config.extraEnv[0].value=warn`.
- **Your own database, with a superuser in the URL** (the usual way to make the migrations pass on a
  self-hosted server): the chart renders and the API pods then refuse to start. The migrations Job and
  the API share one `DATABASE_URL`, so the chart has no way yet to migrate as the owner and serve as
  `xiongbao_app`. Until it does, either point the URL at a role that owns the schema without being a
  superuser or `BYPASSRLS`, or set the same `extraEnv` entry and accept the warning on every boot.
- **RDS, Cloud SQL, Azure Database**: unaffected. Their administrative roles are neither superuser
  nor `BYPASSRLS`.

`config.extraEnv` renders after the chart's own variables, so it is the value the pods get. See
[configuration](../../docs/configuration.md#the-database-role-and-xiongbao_rls_enforce).

### Coming from a release before 0.0.14: a computer now runs as uid 1001

`computers.podSecurityContext` runs a Bot's computer as `pwuser`, uid 1001, in both `shared` and
`sandbox` mode. It was root before. The volumes an existing release created are root-owned, so
something has to hand them over, and that something is `fsGroup`: the kubelet takes ownership of a
volume's contents on mount.

**It does that only where the volume plugin says it can.** The EBS, PD and Azure Disk CSI drivers
do. `hostPath` does not, and `hostPath` is what rancher/local-path-provisioner hands out, which is
the default StorageClass on k3s. There the computer starts as 1001, finds a directory it cannot
write, and refuses to start rather than coming up healthy with a browser profile Chromium silently
replaced. The message names this. Two ways out:

```sh
# Either hand the existing directories to 1001 on the node, or go back to root:
helm upgrade xiongbao ./charts/xiongbao --set computers.podSecurityContext=null
```

**`--reuse-values` will not pick this up.** A new key is not in the old release's values, so an
upgrade run that way keeps running as root and says nothing. Pass the value, or drop the flag.

`fsGroupChangePolicy: OnRootMismatch` is deliberate. Unset means `Always`, which walks every file on
every mount, and a real Chromium profile is tens of thousands of small ones; in `sandbox` mode that
pass would run again on every resume from idle.

### How a rollout is sequenced

Migrations run as a `pre-install,pre-upgrade` Job, so no replica ever serves in front of a schema it
has not seen. An init container would mean every replica racing to migrate the same database. The
one exception is a first install with the bundled database: there the Job is an ordinary one, created
with the database it waits for, because a pre-install hook would run before that database exists.

Every pod that reads the database, the server's and each scheduled Job's, starts with a
`wait-for-database` init container from the same image. It lets the pod start only once the database
accepts that pod's own connection and records every migration its image carries, matched by the hash
the migrator stores, so it cannot pass on a database the migrations have not finished with. It never
waits for something behind it: on a first install the migrations Job runs beside it, and otherwise the
hook has finished before the new pods exist, so `--wait` works either way.

- **An upgrade** passes the wait at once, because the hook migrated first. An old pod that restarts
  meanwhile passes too: the database holds every migration its older image carries, and more.
- **A rollout whose migrations have not run** (`--no-hooks`, or `migrations.enabled: false` with the
  migrations not yet applied by hand) holds its new pods in the wait, which names the migration that is
  missing, while the old ReplicaSet keeps serving. It never starts them on the older schema.
- **It is bounded.** The server waits as long as the migrations Job may run
  (`migrations.activeDeadlineSeconds`, 15 minutes by default), then exits 1 with what it last saw and
  is restarted. A scheduled Job waits three quarters of its own ceiling, then fails with the same
  message, and the next run starts again.

Roll back a failed upgrade rather than leaving half a rollout: `helm upgrade --install --atomic` on
Helm 3, and `--rollback-on-failure` on Helm 4, which renamed the flag. Helm 4 still accepts
`--atomic` on `upgrade` as a deprecated alias and prints a warning, so the Helm 3 spelling keeps
working on both today; it is `helm install --atomic` that Helm 4 removed outright, which is one more
reason this is written as `upgrade --install`.
