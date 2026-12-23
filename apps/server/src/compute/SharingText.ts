import { SHARING } from "./Limits.ts";

/** What agents read about sandboxes that threads and tasks share, and what they read without that. */
export const SHARING_TEXTS = {
  on: {
    list: "`full` names those of this project that run but have no room for this thread, and why: tell the user if they expected you to use one. A `shared` one runs for another thread. bind_compute with a revision source gives this thread a folder and an account of its own there, with its own project's files. The two can't read or stop each other's work, but they share CPU, memory and network, local servers included. It needs no reservation, so what is free can change. From a sandbox, a thread can send a single job to another with offload_compute. A task handed out from a sandbox runs in that one while it has room, so choose none for it.",
    place:
      "for a bind or an offload soon after. One marked `shared` needs no reservation. A retry must",
    isolation:
      "in a folder of its own in your sandbox, at no cost while that has room. On a machine the default is 'shared':",
  },
  off: {
    list: "Those of the user's other threads are not among them. From a sandbox, a thread can send a single job to another with offload_compute. A task handed out from a sandbox gets a new one by itself, so choose none for it.",
    place: "for a bind or an offload soon after. A retry must",
    isolation:
      "in a new sandbox of its own, which costs a start and hourly time. 'shared' costs nothing. On a machine it is the default:",
  },
} as const;

export const sharingText = SHARING_TEXTS[SHARING.on ? "on" : "off"];
