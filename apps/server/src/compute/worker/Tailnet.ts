// Shell run as root in a running sandbox, behind `BOOT_GUARD`, to put it on the user's tailnet as a
// machine of its own and to take it off again.
import type { ComputeTailnetLevel } from "@t3tools/contracts";

export const TAILSCALE = "1.106.6";
/** Its builds by the guest's machine name, with their SHA-256. */
const BUILDS = {
  x86_64: ["amd64", "c5913f5e0ffe507759df6bdc318c6668b808dd798dd48ccdb085403c3b702eb7"],
  aarch64: ["arm64", "76acc25127c51ea02241030e996e986144d8b9e1097140bba84bd37853ed0c28"],
} as const;
const ROOT = "/opt/t3-tailnet";
/** Closed to jobs. It holds the join key for seconds, and the way to the daemon. */
const RUN = "/run/t3-tailnet";
const SOCKET = `${RUN}/tailscaled.sock`;
/** Apart from the worker's groups, so that a new worker leaves it running. */
const GROUP = "/sys/fs/cgroup/t3-tailnet";
const CLIENT = `${ROOT}/tailscale --socket=${SOCKET}`;

/** The user's policy names them, so they can't change. */
export const TAILNET_TAGS: Record<ComputeTailnetLevel, string> = {
  limited: "tag:t3-sandbox",
  full: "tag:t3-sandbox-full",
};

/** What `join` ends with where the reason is known. */
export const NOT_FETCHED = 3;
export const NOT_ADMITTED = 4;

/** Signs out, which removes the machine at once, and ends the daemon whether or not that worked. */
export const leave = `if [ -d ${GROUP} ]; then
  [ ! -S ${SOCKET} ] || timeout 8 ${CLIENT} logout > /dev/null 2>&1 || true
  echo 1 > ${GROUP}/cgroup.kill
  while grep -q 'populated 1' ${GROUP}/cgroup.events; do sleep 0.1; done
  rmdir ${GROUP}
fi
rm -rf ${RUN}
`;

/**
 * Reads the join key from standard input. The script is in the daemon's group too, so `leave` also
 * ends one that is still under way. The state is only in memory: a snapshot of the disk has none.
 */
export const join = (level: ComputeTailnetLevel, name: string) => `umask 077
${leave}mkdir ${GROUP}
echo $$ > ${GROUP}/cgroup.procs
mkdir -p ${RUN}
trap 'rm -f ${RUN}/key' EXIT
head -n 1 > ${RUN}/key
fetch() {
  case "$(uname -m)" in
${Object.entries(BUILDS)
  .map(([machine, [arch, sum]]) => `    ${machine}) arch=${arch} sum=${sum} ;;`)
  .join("\n")}
    *) return 1 ;;
  esac
  rm -rf ${ROOT} && mkdir -p ${ROOT} &&
    curl -fsSL --retry 2 --max-time 60 -o ${ROOT}/archive \\
      https://pkgs.tailscale.com/stable/tailscale_${TAILSCALE}_$arch.tgz &&
    echo "$sum  ${ROOT}/archive" | sha256sum -c --status &&
    tar -xzf ${ROOT}/archive --no-same-owner --strip-components=1 -C ${ROOT} &&
    rm ${ROOT}/archive &&
    echo ${TAILSCALE} > ${ROOT}/version
}
[ "$(cat ${ROOT}/version 2> /dev/null)" = ${TAILSCALE} ] || fetch || exit ${NOT_FETCHED}
# Docker Sandboxes' kernel has the driver, but the image lacks its file.
if [ ! -c /dev/net/tun ]; then
  mkdir -p -m 0755 /dev/net
  mknod -m 0600 /dev/net/tun c 10 200
fi
setsid ${ROOT}/tailscaled --state=mem: --statedir=${RUN} --socket=${SOCKET} --port=0 \\
  --no-logs-no-support > ${RUN}/log 2>&1 < /dev/null &
for _ in $(seq 50); do
  [ ! -S ${SOCKET} ] || break
  sleep 0.2
done
[ -S ${SOCKET} ]
${CLIENT} up --auth-key=file:${RUN}/key --hostname=${name} --advertise-tags=${TAILNET_TAGS[level]} \\
  --accept-dns=${level === "full"} --accept-routes=${level === "full"} --timeout=45s \\
  > /dev/null 2>&1 || exit ${NOT_ADMITTED}
`;
