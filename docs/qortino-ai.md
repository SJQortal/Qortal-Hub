# Qortino AI

Qortino AI is an offline assistant in the desktop Hub. It runs an open
language model on the user's own computer: nothing is sent to a server, and
it works without internet once the model is downloaded. It is the same
Qortino as in Qortal GO (the Android app); most of the code is shared with GO.

It is off until the user opens it. Nothing is downloaded unless they ask.

## What the user sees

- **Sidebar → Qortino AI**, or a click on Qortino on Home, opens a panel on
  the right of the window, over whatever is open (Home, a Q-App, Q-Chat).
  The panel can be made wider, and Escape closes it.
- **First open:** a download screen. It first tries out whether Qortino can run
  on this computer, which takes a second or two. Where he can't, nothing is
  downloaded: the screen says why, what helps, and offers a report to copy.
  Otherwise the download is offered. Qortino's model (Qwen3 4B Instruct 2507,
  Apache-2.0, 2.3 GB) comes from QDN, published under the name `Qortino AI`.
  The download runs as a job of its own: it keeps going when the panel
  closes, retries when peers stop sending, resumes after Hub restarts, and
  says when it is done.
- **Chat:** history, new chat, rename/pin/delete chats, copy an answer,
  "Continue answer" for a reply cut off by the length limit.
- **Answers:** about 5,000 curated answers about Qortal, Q-Apps, Hub and GO
  answer instantly (`goldenAnswers.json`, matched by `goldenMatch.ts`); a
  close match is given to the model as a hint. Q-App and guide cards under
  Qortal answers open the app in a Hub tab, next to the panel.
- **Other models:** settings → Model. Hub downloads models from QDN only,
  never from the web.
  - **A bigger model from QDN:** Qwen3 30B A3B Instruct 2507 (Apache-2.0,
    17.3 GB, best with 32 GB of memory), Unsloth's Q4_K_M in 11 parts
    published with Q-Share under `Qortino AI`, like Qortino's own model
    (`QWEN3_30B_MODEL` in `manifest.ts`). Its download goes through the
    same path and checks: each part is fetched through the node and
    checked against its sha256, and the model is loaded through its first
    part. The node is asked for one part ahead at a time, not all of them.
    The free space is checked before each try, and the download waits and
    tries again when peers stop sending (`qdnModelDownload.ts`, with
    `installJob.ts`'s rules). It downloads through the user's own node only:
    its parts are bigger than the public node carries, and it has no layout
    in smaller parts like Qortino's own model. On the public node the row
    says so and offers no Download, and a download stops if Hub switches to
    the public node: that is checked before each try and right before each
    request to the node (asking for a part, each status check, building and
    saving it), so no part comes through the public node. Stop keeps the
    parts saved so far (and the
    node keeps the chunks it fetched), to carry on from; Remove deletes
    every part.
  - **A file on this computer:** "Add a model file…" opens a file picker
    for any open model in GGUF format, which is used where it is. For a
    model split into several files, the user picks the first part.
  - A model an earlier test build downloaded from a web link stays usable
    if it finished, and can be removed either way.

  The curated answers and Qortino's persona work with every model.

- **Settings:** answer length, text size, Enter sends, how long the model
  stays loaded after closing, graphics card on/off, "Check whether Qortino can
  run here" with a report to copy, delete all chats, remove Qortino's model.
- **Home:** Qortino moves (looks around, blinks, hops, dozes at night),
  now and then says a line in a speech bubble, can be tickled (press and
  hold), and once a model is on the computer there is an "Ask Qortino…" box
  next to him. A question typed there opens the panel in a new chat; the
  model starts loading with the first letter typed.

## How it fits together

```text
Renderer (React)
  src/qortinoAgent/            chat logic, model session, QDN download, models list
  src/components/Group/QortinoAgent/   panel, gate, chat, settings
  src/components/Group/qortinoHome/    Home lines, Ask box, glances
    │  window.qortinoLlm.*  (preload.ts, main window only)
Electron main
  electron/src/qortino-llm.ts         IPC handlers, model process, downloads
  electron/src/qortino-llm-files.ts   Qortino folder, sha256, .part resume
  electron/src/qortino-llm-check.ts   can Qortino run here, and the report
    │  utilityProcess messages (qortino-llm-protocol.ts)
Model process
  electron/src/qortino-llm-worker.ts  node-llama-cpp (llama.cpp)
  electron/src/qortino-llm-engine.ts  why the engine does not start
  electron/src/qortino-llm-memory.ts  Linux memory library, what a model runs on
```

- **Can Qortino run here?** `qortino:checkComputer` writes a model of 0.6 MB
  (`qortino-llm-tiny-model.ts`, made up in code: the same kind and packing as
  Qortino's own, random weights), and a model process of its own opens it and
  calculates with it, on the graphics card where there is one and it is allowed.
  When that crashes, can't calculate or gives no answer for two minutes, another
  process tries the processor alone. When that works, the page switches "Use
  the graphics card" off and says so: a real model may open on that card, and
  then end with its first answer. A computer that passed is not checked again
  until Hub restarts, except with the button in the settings, or when the card
  is switched on or off. The downloads ask it too (`computerCheck.ts`), so a
  download Hub carries on with after a restart stops as well. A check that
  itself fails (a full disk) stops nothing. It says that the engine runs, not
  that a model fits the memory.
- **Every way a load can end has a reason** (`QortinoLoadFailure` in
  `qortino-llm-protocol.ts`), translated by the page (`loadError.ts`): too
  little memory, ended by the system, crashed, a damaged or unknown file, a
  Linux or a processor that is too old, Microsoft's Visual C++ files missing on
  Windows, Hub for Intel Macs on an Apple chip. For an engine that does not
  start, `qortino-llm-engine.ts` looks for the reason itself: node-llama-cpp
  only says that it found none. For a model that does not open, the reason is
  in the engine's log. An engine that is started a second time in one process
  may lose that log (`unexplained`), so a refused load ends the process, and
  the next try gets a new one.
- **Apple chips** have one engine, for the graphics card and the processor;
  "processor only" is that engine with no layers on the card.

- **The model runs in an Electron utility process**, started on the first
  load and stopped on unload. A model that makes llama.cpp abort takes that
  process down, not Hub. While answering, the chat sees "Model is not loaded"
  and loads again. A crash while loading on the graphics card is followed by a
  load on the processor, and the model stays there until Hub restarts, "Use the
  graphics card" is switched off and on, or a load on the processor fails too.
  The settings say what the loaded model runs on, and why
  it is not on the graphics card: no card the engine can use, too little free
  memory on it, or a failed load. When the process ends by itself, the page
  hears `modelLost` and forgets the model.
  An unload that gets no answer within 15 seconds ends the process, except
  behind an answer being written; a load that waits behind it starts again in a
  new one.
- **A shared graphics card:** before each load the engine reads how much of the
  card's memory is free, other programs' use included, and keeps a part of it
  spare. When the layers it picks leave no room for the conversation, the model
  is loaded again with fewer layers, and on the processor when even that does
  not fit.
- **After a load that failed** the worker lets go of the engine at once.
  node-llama-cpp keeps count of what it failed to open, and once that was
  garbage collected, its `dispose()` never ends.
- **Memory on Linux:** Electron's own `malloc` ends the process on a block
  over 1 GiB, and llama.cpp asks for one when it rearranges a model's weights
  for the processor, as it does with Qortino's own. `electron/native/qortino-memory`
  is a small C library that takes over the engine's two memory functions and
  gets the pages from the system instead. It refuses a block over 1 GiB that is
  bigger than the free memory, as the system would otherwise end programs to
  make room; the page then says how much the model needs. The engine's Intel AMX
  buffer can't work with this memory, so it is switched off, and those
  processors use AVX-512. `npm run build` in `electron/` compiles the library
  (it needs a C compiler; without one the build goes on, and only the graphics
  card works), and `afterPack.js` stops a Linux package that lacks it or whose
  engine no longer has the functions it takes over.
- **Engine:** [node-llama-cpp](https://github.com/withcatai/node-llama-cpp)
  (MIT) with its prebuilt llama.cpp binaries: Metal on macOS, Vulkan or the
  processor on Windows and Linux. For Apple chips there is only the Metal one,
  which runs a model on the processor with none of its layers on the graphics
  card. CUDA builds are left out of the packages
  (several hundred MB); Vulkan runs on NVIDIA cards too, with NVIDIA's Vulkan
  driver installed (a compute-only driver has none). The `.so`/`.node`
  files are unpacked from the asar (`electron-builder.config*.json`).
  On Linux, the bundled Qortino model engine requires glibc 2.34 or newer
  and libstdc++ with `GLIBCXX_3.4.30`. The stock system libraries on
  Debian 11 and Ubuntu 20.04 are too old to load this engine.
- **Prompt reuse:** each reply is given the whole conversation; llama.cpp
  keeps what it read last time, so only the new part is read. The system
  prompt is read ahead while the user types (`warmup`). Both are read in pieces
  of a second or a few (`readAhead` in the worker): without a graphics card
  reading takes a while, so the chat shows how far it is, and Stop works
  meanwhile.
- **Files** live in `<userData>/Qortino AI/`: `models/` for Qortino's parts,
  `other-models/<model>/` for the other models Hub downloads. Clean-ups of
  Qortino's own files never touch `other-models/`, so removing or repairing
  Qortino's model leaves the others alone. Paths from the renderer are
  checked to stay inside that folder.
- **Downloads** go through the Hub window's network session (`session.fetch`),
  which trusts the local node's HTTPS certificate and uses the system proxy.
  The main process downloads only from Hub's nodes: an address whose origin
  is not on the list Hub's page may connect to (`isAllowedNodeUrl` in
  `setup.ts`) is refused before anything is fetched. A redirect from a node
  is followed as before (each part is checked against its sha256 anyway).
  The node API key is sent as an `X-API-KEY` header, never in the URL. A
  `.part` file is resumed with a Range request (the public node cuts long
  transfers near 1 GiB). Each part is checked against its sha256.
- **Only the Hub window** can call `qortino:*` IPC (`requireMainWindowSender`);
  Q-Apps cannot.
- **Storage:** chats, settings, the install record and the models list are in
  the window's localStorage under `qortino:` keys. The open chat is saved
  after each finished reply, and as it stands (with the part of a reply
  written so far) when the panel closes, on sign-out and on a page reload.
  Quit Completely ends the page without unload events, so a question still
  being answered then, and its reply so far, are not kept.

## Notes for development

- Qortino AI needs the desktop app; the browser dev server shows no sidebar
  entry and no Home lines.
- `npx vitest run src/qortinoAgent src/components/Group/QortinoAgent
src/components/Group/qortinoHome
src/components/Group/__tests__/HomeQortinoWorkspaceCard electron/src/qortino-llm`
  runs its tests. The last two match by the start of the file name:
  `HomeQortinoWorkspaceCard*.test.tsx` and `qortino-llm*.test.ts` (the
  main process's tests, such as `qortino-llm.freeSpace.test.ts`).
- The curated answers, the Q-App catalog and the persona are written in
  English (as in GO); the model answers in the user's language when asked
  in it. All of the UI is translated.
