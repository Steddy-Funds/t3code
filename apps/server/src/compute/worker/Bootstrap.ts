// Shell run as root in a running sandbox. Any failing line fails the attempt to reach it.
import type { ComputeTargetRef } from "@t3tools/contracts";

import { JOB_GROUPS } from "./Processes.ts";

// Node 26 builds need libatomic, which the sbx image lacks.
const NODE = "24.24.0";
const ROOT = "/opt/t3-compute";
const NODE_BIN = `${ROOT}/node/bin`;
const STATE = "/var/lib/t3-compute";
const WORKER_GROUP = `${JOB_GROUPS}-worker`;

/** Reports this boot, then waits: a script the host hasn't released must change nothing. */
export const BOOT_GUARD = `set -eu
image_path=$PATH
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
echo "t3-boot $(cat /proc/sys/kernel/random/boot_id) $(cut -d' ' -f1 /proc/uptime)" >&2
read -r go
[ "$go" = go ]
cd /
`;

/**
 * Ends whatever an earlier worker left running, then brings the worker up to date from the archive
 * on stdin. It can run again at any point: files, workspace records and skills stay. The image may
 * have no Node, so it gets the pinned one.
 */
export const install = (owner: string) => `umask 022
mkdir -p -m 0700 ${STATE}
echo ${owner} > ${STATE}/owner
for group in ${WORKER_GROUP} ${JOB_GROUPS}; do
  [ -d $group ] || continue
  echo 1 > $group/cgroup.kill
  while grep -q 'populated 1' $group/cgroup.events; do sleep 0.1; done
  for job in $group/*/; do [ ! -d $job ] || rmdir $job; done
  rmdir $group
done
echo 1 > /proc/sys/fs/protected_hardlinks
echo 1 > /proc/sys/fs/protected_symlinks
id t3-job > /dev/null 2>&1 ||
  useradd --create-home --home-dir /home/t3-job --user-group --shell /bin/bash t3-job
rm -rf ${ROOT}/worker
mkdir -p ${ROOT}/skills ${ROOT}/worker/node_modules
tar -xf - --no-same-owner -C ${ROOT}/worker/node_modules
if [ "$(${NODE_BIN}/node --version 2> /dev/null)" != v${NODE} ]; then
  case "$(uname -m)" in
    x86_64) arch=x64 sum=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 ;;
    aarch64) arch=arm64 sum=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 ;;
    *) exit 1 ;;
  esac
  curl -fsSL --retry 2 --max-time 300 -o ${ROOT}/node.tar.gz \\
    "https://nodejs.org/dist/v${NODE}/node-v${NODE}-linux-$arch.tar.gz"
  echo "$sum  ${ROOT}/node.tar.gz" | sha256sum -c --status
  rm -rf ${ROOT}/node ${ROOT}/node.part
  mkdir ${ROOT}/node.part
  tar -xzf ${ROOT}/node.tar.gz --no-same-owner --strip-components=1 -C ${ROOT}/node.part
  mv ${ROOT}/node.part ${ROOT}/node
  rm ${ROOT}/node.tar.gz
fi
# A login shell may start from its own PATH.
echo 'case ":$PATH:" in *:${NODE_BIN}:*) ;; *) PATH="$PATH:${NODE_BIN}" ;; esac' \\
  > /etc/profile.d/t3-compute.sh
`;

/** Joins its group before it looks at the owner, so a late one is either killed or refused. */
export const launch = ({ targetId, generation }: ComputeTargetRef, owner: string) =>
  `mkdir -p ${WORKER_GROUP}
echo $$ > ${WORKER_GROUP}/cgroup.procs
[ "$(cat ${STATE}/owner)" = ${owner} ]
exec ${NODE_BIN}/node ${ROOT}/worker/node_modules/compute-worker.mjs supervise ${targetId} ${generation} "$image_path:${NODE_BIN}"`;
