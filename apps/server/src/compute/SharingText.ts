import { SHARING } from "./Limits.ts";

/** What agents read about sandboxes that threads and tasks share, and what they read without that. */
export const SHARING_TEXTS = {
  on: {
    list: "`full` names those of this project that run but have no room for this thread, and why: tell the user if they expected you to use one. A `shared` one runs for another thread. bind_compute with a revision source gives this thread a folder and an account of its own there, with its own project's files. The two can't read or stop each other's work, but they share CPU, memory and network, local servers included. It needs no reservation, so what is free can change. From a sandbox, a thread can send a single job to another with offload_compute. A task handed out from a sandbox runs in that one while it has room, so choose none for it.",
    place:
      "for a bind or an offload soon after. One marked `shared` needs no reservation. A retry must",
    move: "T3 takes one that runs for this project and has room, or makes one, puts the project there under an account of your own, and you go on there from your next turn. Call it first when the user, their instructions or the project's setting wants this work in a sandbox, also for one thing alone: a container or folder you set up on this machine is no sandbox. Pass `ownSandbox: true` if the work runs code the user doesn't trust, even one package, or the user wants a new one or one apart from other work. This call takes no size: if the work needs a certain CPU or memory, use list_compute, create_compute and bind_compute instead. For one the user points to, use list_compute and bind_compute.",
    own: "Makes a new sandbox that no other work joins, also at each later move.",
    isolation:
      "If you work in a sandbox, omit it: each task then starts with all your files, uncommitted edits included, in a folder of its own in your sandbox, at no cost while that has room. On a machine the default is 'shared': your own files, where tasks that write at once get in each other's way. 'worktree': files of its own, in a sandbox or a new checkout, by `place`, from your commit without uncommitted edits.",
  },
  off: {
    list: "Those of the user's other threads are not among them. From a sandbox, a thread can send a single job to another with offload_compute. A task handed out from a sandbox gets a new one by itself, so choose none for it.",
    place: "for a bind or an offload soon after. A retry must",
    move: "T3 makes one for this thread, puts the project there, and you go on there from your next turn. Call it first when the user, their instructions or the project's setting wants this work in a sandbox, also when only one thing is to run there, such as a package the user doesn't trust. This call takes no size: if the work needs a certain CPU or memory, use list_compute, create_compute and bind_compute instead.",
    own: "Changes nothing here: each thread has a sandbox of its own.",
    isolation:
      "In a sandbox, 'shared' costs nothing and suits one task at a time. Omit it for several at once: each starts with all your files, uncommitted edits too, in a new sandbox, for a start and hourly time. 'shared', the default on a machine, is your own files, where tasks writing at once get in each other's way. 'worktree': its own files, in a sandbox or new checkout, by `place`, from your commit, no edits.",
  },
} as const;

export const sharingText = SHARING_TEXTS[SHARING.on ? "on" : "off"];
