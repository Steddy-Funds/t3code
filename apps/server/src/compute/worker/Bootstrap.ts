// Shell run as root in a running sandbox. Any failing line fails the attempt to reach it.
import type { ComputeDigest, ComputeTargetRef, ComputeWorkspaceId } from "@t3tools/contracts";

import { OWN_DISK } from "../Core.ts";
import { partialPath } from "../workspace/Blobs.ts";
import { JOB_GROUPS, STATE, TEMPORARY } from "./Processes.ts";

// Node 26 builds need libatomic, which the sbx image lacks.
export const NODE = "24.24.0";
/** Its builds by the guest's machine name, with their SHA-256. */
export const NODE_BUILDS = {
  x86_64: ["x64", "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937"],
  aarch64: ["arm64", "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8"],
} as const;
export type NodeBuild = (typeof NODE_BUILDS)[keyof typeof NODE_BUILDS];
export const nodeUrl = (arch: string) =>
  `https://nodejs.org/dist/v${NODE}/node-v${NODE}-linux-${arch}.tar.gz`;
const ROOT = "/opt/t3-compute";
const NODE_BIN = `${ROOT}/node/bin`;
const WORKER_GROUP = `${JOB_GROUPS}-worker`;

/** Parts of large files on their way in. The home folder of Boat's user is closed to jobs. */
const PARTS = "/home/user/.t3-part-";
/** Each try has its own, so that a late one can't change what is being read. */
export const partPath = (blob: ComputeDigest, index: number, nth: number) =>
  `${PARTS}${blob}-${index}-${nth}`;

/** Where the worker's archive waits for `start` if the provider's own command brings it. */
const WORKERS = "/home/user/.t3-worker-";
export const workerPath = (owner: string) => `${WORKERS}${owner}`;
/** Only root can change this copy between the check and the unpacking. */
const WORKER = `${STATE}/worker.tar`;

/** Puts parts of a blob at their place in the file that the worker keeps until its final chunk. */
export const joinParts = (
  id: ComputeWorkspaceId,
  blob: ComputeDigest,
  /** The try that brought each of them. */
  parts: ReadonlyMap<number, number>,
  partBytes: number,
) => `umask 077
trap 'rm -f ${PARTS}${blob}-*' EXIT
for part in ${Array.from(parts, (part) => part.join("-")).join(" ")}; do
  dd if=${PARTS}${blob}-$part of=${STATE}/${partialPath(id, blob)} \\
    bs=${partBytes} seek=\${part%-*} conv=notrunc 2> /dev/null
done`;

/** Reports this guest, then waits: a script the host hasn't released must change nothing. */
export const BOOT_GUARD = `set -eu
image_path=$PATH
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
echo "t3-boot $(cat /proc/sys/kernel/random/boot_id) $(cut -d' ' -f1 /proc/uptime)" \\
  "$(uname -m) $(${NODE_BIN}/node --version 2> /dev/null || echo none)" >&2
read -r go worker_bytes node_bytes
[ "$go" = go ]
cd /
`;

/**
 * What `BOOT_GUARD` waits for. The worker and Node follow it, each an uncompressed archive. Without
 * bytes of the worker, `start` takes it from `workerPath`.
 */
export const go = (workerBytes = 0, nodeBytes = 0) =>
  new TextEncoder().encode(`go ${workerBytes} ${nodeBytes}\n`);

/**
 * A port that Docker publishes from a network with IPv6 is open to everyone at the sandbox's public
 * address: its packets are forwarded, and Boat's firewall only covers what the sandbox itself
 * receives. Docker leaves a table that isn't its own alone.
 */
const CLOSE_CONTAINERS = `outside=$({ ip -4 route show default; ip -6 route show default; } |
  sed -n 's/.* dev \\([^ ]*\\).*/"\\1"/p' | sort -u | paste -sd, -)
nft -f - << END
table inet t3_compute
delete table inet t3_compute
table inet t3_compute {
  chain forward {
    type filter hook forward priority -10
    iifname { $outside } ct state new drop
  }
}
END
`;

/** What `start` says if threads get no disk of their own. */
export const NO_DISK = "t3-disk none";

/**
 * Puts what threads have on a disk of its own, once: from then on `STATE` is there, and where it
 * leads stays. Without that disk the same folders are on the main one, and the start goes on.
 */
export const makeOwnDisk = (docker: boolean) => {
  const image = `${OWN_DISK}.img`;
  return `# Who can read the image can read every thread's files, and who can read the lock can hold it.
umask 077
(
flock 9
if [ ! -e ${STATE} ]; then
  mkdir -p -m 0755 ${OWN_DISK}
  grep -q " ${OWN_DISK} " /proc/mounts || {
    free=$(df --output=avail -B1M ${OWN_DISK} | tail -n 1) &&
    # All of it at once, which writes nothing. Space that is only found to be missing later loses
    # what threads wrote without an error, so mkfs may not give any back either.
    fallocate -l $((free * ${docker ? 50 : 75} / 100))M ${image} &&
    mkfs.ext4 -q -F -m 1 -i 8192 -E nodiscard ${image} &&
    mount -o loop,nosuid,nodev,noatime ${image} ${OWN_DISK}
  } || {
    rm -f ${image}
    echo "${NO_DISK}" >&2
  }
  mkdir -p -m 0755 ${OWN_DISK}/home
  mkdir -p ${OWN_DISK}/tmp ${OWN_DISK}/state
  ln -sfn ${OWN_DISK}/tmp ${TEMPORARY}
  ln -s ${OWN_DISK}/state ${STATE}
fi
) 9> ${OWN_DISK}.lock
`;
};

/**
 * Ends whatever an earlier worker left running, brings the worker up to date and starts it. It can
 * run again at any point: files, workspace records and skills stay. It joins the worker's group
 * before it looks at the owner, so a late one is either killed or refused, also halfway. The image
 * may have no Node, so it gets the pinned one, which it downloads if the host sends none.
 */
export const start = (
  { targetId, generation }: ComputeTargetRef,
  owner: string,
  {
    docker,
    local,
    ownDisk,
    ownMemoryBytes,
    worker,
  }: {
    readonly docker: boolean;
    readonly local: boolean;
    readonly ownDisk: boolean;
    readonly ownMemoryBytes: number;
    /** The digest of its archive. */
    readonly worker: ComputeDigest;
  },
) => `${ownDisk ? makeOwnDisk(docker) : ""}umask 022
mkdir -p -m 0700 ${STATE}
echo ${owner} > ${STATE}/owner
for group in ${WORKER_GROUP} ${JOB_GROUPS}; do
  [ -d $group ] || continue
  echo 1 > $group/cgroup.kill
  while grep -q 'populated 1' $group/cgroup.events; do sleep 0.1; done
  for job in $group/*/*/ $group/*/; do [ ! -d $job ] || rmdir $job; done
  rmdir $group
done
mkdir -p ${WORKER_GROUP}
echo $$ > ${WORKER_GROUP}/cgroup.procs
[ "$(cat ${STATE}/owner)" = ${owner} ]
echo 1 > /proc/sys/fs/protected_hardlinks
echo 1 > /proc/sys/fs/protected_symlinks
${docker && !local ? CLOSE_CONTAINERS : ""}rm -rf ${ROOT}/worker ${ROOT}/node.part
rm -f ${PARTS}*
mkdir -p ${ROOT}/skills ${ROOT}/attachments ${ROOT}/worker/node_modules ${ROOT}/node.part
# A thread is told the names of its own, and can't list those of the others.
chmod 0711 ${ROOT}/skills ${ROOT}/attachments
# Its headers are a third of the files' size, and node-gyp downloads its own.
unpack_node() {
  tar "$@" --no-same-owner --strip-components=1 --exclude="node-v${NODE}-*/include" -C ${ROOT}/node.part
}
download_node() {
  case "$(uname -m)" in
${Object.entries(NODE_BUILDS)
  .map(([machine, [arch, sum]]) => `    ${machine}) url=${nodeUrl(arch)} sum=${sum} ;;`)
  .join("\n")}
    *) exit 1 ;;
  esac
  curl -fsSL --retry 2 --max-time 300 -o ${ROOT}/node.tar.gz $url
  echo "$sum  ${ROOT}/node.tar.gz" | sha256sum -c --status
  unpack_node -xzf ${ROOT}/node.tar.gz
  rm ${ROOT}/node.tar.gz
}
download=
if [ "$(${NODE_BIN}/node --version 2> /dev/null)" = v${NODE} ]; then
  rmdir ${ROOT}/node.part
elif [ $node_bytes = 0 ]; then
  download_node &
  download=$!
fi
unpack_worker() {
  tar "$@" --no-same-owner -C ${ROOT}/worker/node_modules
}
if [ $worker_bytes = 0 ]; then
  cp ${workerPath(owner)} ${WORKER}
  echo "${worker}  ${WORKER}" | sha256sum -c --status
  unpack_worker -xf ${WORKER}
else
  # tar would read on past the end of its archive.
  head -c $worker_bytes | unpack_worker -xf -
fi
rm -f ${WORKERS}* ${WORKER}
[ $node_bytes = 0 ] || head -c $node_bytes | unpack_node -xf -
[ -z "$download" ] || wait $download
if [ -d ${ROOT}/node.part ]; then
  rm -rf ${ROOT}/node
  mv ${ROOT}/node.part ${ROOT}/node
fi
# A login shell may start from its own PATH.
echo 'case ":$PATH:" in *:${NODE_BIN}:*) ;; *) PATH="$PATH:${NODE_BIN}" ;; esac' \\
  > /etc/profile.d/t3-compute.sh
exec ${NODE_BIN}/node --expose-gc ${ROOT}/worker/node_modules/compute-worker.mjs supervise ${targetId} ${generation} "$image_path:${NODE_BIN}" ${ownMemoryBytes}${docker ? " docker" : ""}`;
