// Shell run as root in a sandbox while its create is under way. Any failing line fails the create.
import type { ComputeTargetRef } from "@t3tools/contracts";

const NODE = "26.14.0";
const ROOT = "/opt/t3-compute";

/** Reports this boot, then waits: a script the host hasn't released must change nothing. */
export const BOOT_GUARD = `set -eu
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
  x86_64) arch=x64 sum=a7fa9204c3f21869de0e3e6658ad8fbd119ade99de373d5791c3b72a7f34341c ;;
  aarch64) arch=arm64 sum=206121672327663b8b41d73a3a72bd412f4e5d336aad55cbdb3abe4af06787c7 ;;
  *) exit 1 ;;
esac
curl -fsSL --retry 2 --max-time 300 -o ${ROOT}/node.tar.gz \\
  "https://nodejs.org/dist/v${NODE}/node-v${NODE}-linux-$arch.tar.gz"
echo "$sum  ${ROOT}/node.tar.gz" | sha256sum -c --status
tar -xzf ${ROOT}/node.tar.gz --no-same-owner --strip-components=1 -C ${ROOT}/node
rm ${ROOT}/node.tar.gz
`;

export const launch = ({ targetId, generation }: ComputeTargetRef) =>
  `exec ${ROOT}/node/bin/node ${ROOT}/worker/node_modules/compute-worker.mjs supervise ${targetId} ${generation}`;
