// Shell run as root in a sandbox while its create is under way. Any failing line fails the create.
import type { ComputeTargetRef } from "@t3tools/contracts";

// Node 26 builds need libatomic, which the sbx image lacks.
const NODE = "24.24.0";
const ROOT = "/opt/t3-compute";
const NODE_BIN = `${ROOT}/node/bin`;

/** Reports this boot, then waits: a script the host hasn't released must change nothing. */
export const BOOT_GUARD = `set -eu
image_path=$PATH
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
echo "t3-boot $(cat /proc/sys/kernel/random/boot_id) $(cut -d' ' -f1 /proc/uptime)" >&2
read -r go
[ "$go" = go ]
cd /
`;

/** Reads the worker archive from stdin. The image may have no Node, so it gets the pinned one. */
export const INSTALL = `umask 022
echo 1 > /proc/sys/fs/protected_hardlinks
echo 1 > /proc/sys/fs/protected_symlinks
mkdir ${ROOT} ${ROOT}/skills ${ROOT}/node ${ROOT}/worker ${ROOT}/worker/node_modules
mkdir -m 0700 /var/lib/t3-compute
useradd --create-home --home-dir /home/t3-job --user-group --shell /bin/bash t3-job
tar -xf - --no-same-owner -C ${ROOT}/worker/node_modules
case "$(uname -m)" in
  x86_64) arch=x64 sum=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 ;;
  aarch64) arch=arm64 sum=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 ;;
  *) exit 1 ;;
esac
curl -fsSL --retry 2 --max-time 300 -o ${ROOT}/node.tar.gz \\
  "https://nodejs.org/dist/v${NODE}/node-v${NODE}-linux-$arch.tar.gz"
echo "$sum  ${ROOT}/node.tar.gz" | sha256sum -c --status
tar -xzf ${ROOT}/node.tar.gz --no-same-owner --strip-components=1 -C ${ROOT}/node
rm ${ROOT}/node.tar.gz
# A login shell may start from its own PATH.
echo 'case ":$PATH:" in *:${NODE_BIN}:*) ;; *) PATH="$PATH:${NODE_BIN}" ;; esac' \\
  > /etc/profile.d/t3-compute.sh
`;

export const launch = ({ targetId, generation }: ComputeTargetRef) =>
  `exec ${NODE_BIN}/node ${ROOT}/worker/node_modules/compute-worker.mjs supervise ${targetId} ${generation} "$image_path:${NODE_BIN}"`;
