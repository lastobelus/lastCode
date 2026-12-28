import DocumentPages, { sanitizeDocumentHtml } from "./DocumentPages";
import { act, fakeTimers, render, stubGlobal, type Screen } from "../../../test/render";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { isMacPlatform } from "~/lib/utils";
import "~/index.css";

// Prepare the real worker before tests; Vite's worker transform adds a large inline source map.
const { refresh, assetUrlState, pdfOpens, pdfWorkerUrl } = await vi.hoisted(async () => {
  const { default: source } = await import("pdfjs-dist/build/pdf.worker.min.mjs?raw");
  return {
    refresh: vi.fn<() => Promise<string | null>>(),
    assetUrlState: vi.fn<() => import("~/assets/assetUrls").AssetUrlState>(),
    pdfOpens: [] as Array<(task: import("pdfjs-dist").PDFDocumentLoadingTask) => void>,
    pdfWorkerUrl: URL.createObjectURL(new Blob([source], { type: "text/javascript" })),
  };
});

vi.mock(import("pdfjs-dist/build/pdf.worker.min.mjs?url"), () => ({
  default: pdfWorkerUrl,
}));

// Like the real hook, the callback is a new function whenever its resource object is.
let refreshers = new WeakMap<object, () => Promise<string | null>>();
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlRefresh: (_environmentId, resource) => {
    if (!resource) return refresh;
    let callback = refreshers.get(resource);
    if (!callback) refreshers.set(resource, (callback = () => refresh()));
    return callback;
  },
  useAssetUrlState: assetUrlState,
}));
// Hands each document pdf.js opens to the PDF test, which awaits its load instead of a poll window.
vi.mock(import("./pdfDocument"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    openPdf: (bytes) => {
      const task = actual.openPdf(bytes);
      pdfOpens.shift()?.(task);
      return task;
    },
  };
});
// The real source view highlights through a worker pool; the text it receives is what matters here.
// Never load the original: its highlighter graph can outlast waitFor on a cold CI browser.
vi.mock(import("./ReadOnlySourcePreview"), () => ({
  default: ({ text, wordWrap }: { text: string; wordWrap?: boolean }) => (
    <pre data-word-wrap={String(wordWrap)}>{text}</pre>
  ),
}));

// The Word engine compiles about 30 MB of WebAssembly in a fresh worker per document, which took
// 10-17 s per test on loaded CI runners. These tests cover fetching, preparation and remounts, so
// the stand-in shows the prepared body's text instead of laying it out.
vi.mock(import("./office/WordDocument"), async () => {
  const { use } = await import("react");
  const { default: Zip } = await import("jszip");
  const texts = new WeakMap<ArrayBuffer, Promise<string>>();
  const read = (bytes: ArrayBuffer) =>
    Zip.loadAsync(bytes)
      .then((zip) => zip.file("word/document.xml")!.async("string"))
      .then((xml) => xml.replace(/<[^>]+>/g, " "));
  return {
    default: ({ bytes }: { bytes: ArrayBuffer }) => {
      let text = texts.get(bytes);
      if (!text) texts.set(bytes, (text = read(bytes)));
      return <pre>{use(text)}</pre>;
    },
  };
});

import { AttachmentFilePreview } from "./AttachmentFilePreview";
import LargeTextViewer from "./LargeTextViewer";
import { MermaidFilePreview } from "./MermaidFilePreview";
import JSZip from "jszip";
import BinaryViewer from "./BinaryViewer";
import demoDmgUrl from "../../../test/fixtures/disk-images/demo.dmg?url";
import type { TextPreviewResult } from "./largeTextProtocol";
import type { ReactElement } from "react";
import { ToastProvider } from "~/components/ui/toast";
import { shouldTypeToFocusComposer } from "~/components/chat/composerFocusRedirect";
import type {
  NotebookCell,
  OfficeWorkerRequest,
  OfficeWorkerResult,
} from "./officePreviewProtocol";

const utf8 = (value: string) => new TextEncoder().encode(value);

// One TAR member: a 512-byte header, then the content padded to whole blocks. `size` overrides
// the header's size field for members whose length comes from a PAX record or exceeds a limit.
function tarMember(
  name: string,
  content: string | Uint8Array = "",
  { type = "0", size, linkname = "" }: { type?: string; size?: number; linkname?: string } = {},
) {
  const payload = typeof content === "string" ? utf8(content) : content;
  const bytes = new Uint8Array(512 + Math.ceil(payload.length / 512) * 512);
  const write = (offset: number, value: string) => bytes.set(utf8(value), offset);
  write(0, name);
  write(124, (size ?? payload.length).toString(8).padStart(11, "0") + "\0");
  bytes.fill(32, 148, 156);
  write(156, type);
  write(157, linkname);
  const checksum = bytes.subarray(0, 512).reduce((sum, byte) => sum + byte, 0);
  write(148, checksum.toString(8).padStart(6, "0") + "\0 ");
  bytes.set(payload, 512);
  return bytes;
}

// A blob URL revoked when its `using` scope ends, after any screen declared later unmounts.
function objectUrl(content: Blob | BlobPart[]) {
  const url = URL.createObjectURL(content instanceof Blob ? content : new Blob(content));
  return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
}

function terminating(worker: Worker) {
  return Object.assign(worker, { [Symbol.dispose]: () => worker.terminate() });
}

function officeWorker() {
  return terminating(
    new Worker(new URL("./officePreview.worker.ts", import.meta.url), { type: "module" }),
  );
}

async function sqliteBytes(sql: string) {
  const [{ default: initSqlJs }, { default: wasmUrl }] = await Promise.all([
    import("sql.js"),
    import("sql.js/dist/sql-wasm.wasm?url"),
  ]);
  const SQL = await initSqlJs({ locateFile: () => wasmUrl });
  const database = new SQL.Database();
  database.run(sql);
  const bytes = new Uint8Array(database.export());
  database.close();
  return bytes;
}

function fileAttachment(name: string, file: Blob, mimeType = file.type) {
  return (
    <AttachmentFilePreview name={name} mimeType={mimeType} sizeBytes={file.size} file={file} />
  );
}

const waitForText = (screen: Screen, text: string, timeout?: number) =>
  vi.waitFor(() => expect(screen.container.textContent).toContain(text), timeout);

const scrollViewport = (screen: Screen) =>
  screen.container.querySelector<HTMLElement>('[tabindex="0"]')!;
const wheel = (target: Element, deltaY: number) =>
  act(() =>
    target.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true })),
  );

// Stubs Worker to record each text preview worker and when it finishes indexing its file.
function recordTextWorkers() {
  const workers: Worker[] = [];
  const indexed: Promise<void>[] = [];
  const stub = stubGlobal(
    "Worker",
    class extends Worker {
      constructor(...args: ConstructorParameters<typeof Worker>) {
        super(...args);
        workers.push(this);
        indexed.push(
          new Promise((resolve) =>
            this.addEventListener("message", (event: MessageEvent<TextPreviewResult>) => {
              if (event.data.type === "meta" && event.data.complete) resolve();
            }),
          ),
        );
      }
    },
  );
  return Object.assign(stub, { workers, indexed });
}

function grantAssetUrl(
  url: string,
  grant: { expiresAt?: number; fileRevision?: string; waiting?: boolean } = {},
) {
  assetUrlState.mockReturnValue({ _tag: "Success", url, expiresAt: 0, ...grant });
}

// Real worker imports and WASM initialization can exceed waitFor's default second
// when the full browser project runs concurrently on CI.
describe("bounded binary previews", () => {
  it("names archive folders whose paths have leading slashes, repeated slashes or ./", async () => {
    using archive = objectUrl([
      tarMember("/a//hello.txt", "nested hello"),
      tarMember("a/hello.txt", "plain hello"),
      // `tar cf x.tar .` names every member from "./"; `tar cf x.tar a/./dot.txt` keeps the inner one.
      tarMember("./a/./dot.ipynb", "dot hello"),
      // ...and starts with a directory member for the root itself, named ".".
      tarMember(".", "", { type: "5" }),
      tarMember("a/notes.rtf", "{\\rtf1 rtf hello}"),
    ]);
    await using screen = await render(
      <BinaryViewer src={archive.url} name="paths.tar" kind="archive" />,
    );
    const buttons = () => [...screen.container.querySelectorAll<HTMLButtonElement>("tbody button")];
    const rows = () => buttons().map((button) => button.textContent);
    const back = () =>
      screen.container.querySelector<HTMLButtonElement>('[aria-label="Back to archive"]')!;
    const preview = () => screen.container.querySelector("pre")?.textContent;
    await vi.waitFor(() => expect(rows()).toEqual(["a"]), 10_000);
    await act(() => buttons()[0]!.click());
    await vi.waitFor(() =>
      expect(rows()).toEqual(["dot.ipynb", "hello.txt", "hello.txt", "notes.rtf"]),
    );
    await act(() => buttons()[1]!.click());
    await vi.waitFor(() => expect(preview()).toContain("nested hello"), 10_000);
    await act(() => back().click());
    await act(() => buttons()[2]!.click());
    await vi.waitFor(() => expect(preview()).toContain("plain hello"), 10_000);
    await act(() => back().click());
    await act(() => buttons()[0]!.click());
    await vi.waitFor(() => expect(preview()).toContain("dot hello"), 10_000);
    await act(() => back().click());
    await vi.waitFor(() =>
      expect(rows()).toEqual(["dot.ipynb", "hello.txt", "hello.txt", "notes.rtf"]),
    );
    await act(() => buttons()[3]!.click());
    await vi.waitFor(() => expect(preview()).toContain("rtf hello"), 10_000);
    await act(() => back().click());
    await vi.waitFor(() =>
      expect(rows()).toEqual(["dot.ipynb", "hello.txt", "hello.txt", "notes.rtf"]),
    );
    const parent = () =>
      screen.container.querySelector<HTMLButtonElement>('[aria-label="Parent folder"]')!;
    await act(() => parent().click());
    expect(parent().disabled).toBe(true);
    expect(rows()).toEqual(["a"]);
  });

  it("lays out right-to-left archive entry names right to left", async () => {
    const src = URL.createObjectURL(
      await new JSZip()
        .file("דוח שנתי מפורט לשנה הקודמת.txt", "שלום")
        .file("readme.txt", "hello")
        .generateAsync({ type: "blob" }),
    );
    try {
      await using screen = await render(<BinaryViewer src={src} name="docs.zip" kind="archive" />);
      const names = () => [
        ...screen.container.querySelectorAll<HTMLSpanElement>("tbody button > span"),
      ];
      await vi.waitFor(() => expect(names()).toHaveLength(2), 10_000);
      const hebrew = names().find((name) => name.textContent?.startsWith("דוח"))!;
      expect(hebrew.getAttribute("dir")).toBe("rtl");
      await act(() => hebrew.closest("button")!.click());
      await vi.waitFor(() =>
        expect(screen.container.querySelector("pre")?.textContent).toBe("שלום"),
      );
      const heading = [...screen.container.querySelectorAll("span")].find(
        (span) => span.textContent === "דוח שנתי מפורט לשנה הקודמת.txt",
      );
      expect(heading?.getAttribute("dir")).toBe("rtl");
    } finally {
      URL.revokeObjectURL(src);
    }
  });

  it("opens archive folders at the top of their list", async () => {
    const zip = new JSZip();
    for (let i = 0; i < 60; i++) {
      zip.file(`root-${String(i).padStart(2, "0")}.txt`, "root");
      zip.file(`z/inner-${String(i).padStart(2, "0")}.txt`, "inner");
    }
    const src = URL.createObjectURL(await zip.generateAsync({ type: "blob" }));
    try {
      await using screen = await render(
        <div className="flex h-[300px] flex-col">
          <BinaryViewer src={src} name="deep.zip" kind="archive" />
        </div>,
      );
      const list = () => screen.container.querySelector("tbody")!.closest<HTMLElement>("div")!;
      const button = (name: string) =>
        [...screen.container.querySelectorAll<HTMLButtonElement>("tbody button")].find(
          (candidate) => candidate.textContent === name,
        )!;
      await vi.waitFor(() => expect(button("z")).toBeDefined(), 10_000);
      list().scrollTop = list().scrollHeight;
      expect(list().scrollTop).toBeGreaterThan(0);
      await act(() => button("z").click());
      await vi.waitFor(() => expect(button("inner-00.txt")).toBeDefined());
      expect(list().scrollTop).toBe(0);
      list().scrollTop = list().scrollHeight;
      expect(list().scrollTop).toBeGreaterThan(0);
      await act(() =>
        screen.container.querySelector<HTMLButtonElement>('[aria-label="Parent folder"]')!.click(),
      );
      expect(button("z")).toBeDefined();
      expect(list().scrollTop).toBe(0);
    } finally {
      URL.revokeObjectURL(src);
    }
  });

  it("cancels an in-flight disk image member read when leaving it", async () => {
    const transform = async (bytes: Uint8Array<ArrayBuffer>, stream: GenericTransformStream) =>
      new Uint8Array(
        await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer(),
      );
    const toBase64 = (bytes: Uint8Array) =>
      btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
    const demo = new Uint8Array(await (await fetch(demoDmgUrl)).arrayBuffer());
    const rawFiles = await transform(
      demo.slice(5774, 5774 + 235),
      new DecompressionStream("deflate"),
    );
    // Split demo.dmg's shared data chunk so Info.plist and Demo occupy separate uncached ranges.
    const fileChunks = await Promise.all(
      [0, 1, 2, 3].map((index) =>
        transform(
          rawFiles.slice(index * 4096, (index + 1) * 4096),
          new CompressionStream("deflate"),
        ),
      ),
    );
    const parts = [demo.subarray(6402, 6402 + 5511), ...fileChunks];
    const offsets: number[] = [];
    let offset = 0;
    for (const part of parts) {
      offsets.push(offset);
      offset += part.length;
    }
    const chunks = [
      [0x80000005, 0, 2010, offsets[0]!, parts[0]!.length],
      [0, 2010, 1686, 0, 0],
      ...fileChunks.map(
        (chunk, index) =>
          [0x80000005, 3696 + index * 8, 8, offsets[index + 1]!, chunk.length] as const,
      ),
      [0xffffffff, 3728, 0, 0, 0],
    ] as const;
    const table = new Uint8Array(204 + chunks.length * 40);
    const tableView = new DataView(table.buffer);
    table.set(new TextEncoder().encode("mish"));
    tableView.setUint32(4, 1);
    tableView.setBigUint64(16, 3728n);
    tableView.setUint32(200, chunks.length);
    chunks.forEach(([type, start, count, chunkOffset, length], index) => {
      const at = 204 + index * 40;
      tableView.setUint32(at, type);
      tableView.setBigUint64(at + 8, BigInt(start));
      tableView.setBigUint64(at + 16, BigInt(count));
      tableView.setBigUint64(at + 24, BigInt(chunkOffset));
      tableView.setBigUint64(at + 32, BigInt(length));
    });
    const plist = new TextEncoder().encode(
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>resource-fork</key><dict><key>blkx</key><array><dict><key>CFName</key><string>disk image (Apple_HFS : 0)</string><key>Data</key><data>${toBase64(table)}</data></dict></array></dict></dict></plist>`,
    );
    const trailer = new Uint8Array(512);
    const trailerView = new DataView(trailer.buffer);
    trailer.set(new TextEncoder().encode("koly"));
    trailerView.setUint32(4, 4);
    trailerView.setUint32(8, 512);
    trailerView.setBigUint64(32, BigInt(offset));
    trailerView.setBigUint64(216, BigInt(offset));
    trailerView.setBigUint64(224, BigInt(plist.length));
    trailerView.setBigUint64(492, 3728n);
    const image = new Uint8Array(offset + plist.length + trailer.length);
    let cursor = 0;
    for (const part of [...parts, plist, trailer]) {
      image.set(part, cursor);
      cursor += part.length;
    }
    const infoRange = `bytes=${offsets[2]!}-${offsets[2]! + fileChunks[1]!.length - 1}`;

    const session = cdp();
    let heldNetworkId: string | undefined;
    const failed = vi.fn();
    const onAttached = (event: { sessionId: string }) => {
      void session
        .send("Target.sendMessageToTarget", {
          sessionId: event.sessionId,
          message: JSON.stringify({ id: 1, method: "Network.enable" }),
        })
        .catch(() => undefined);
    };
    const onTargetMessage = (event: { message: string }) => {
      const parsed = JSON.parse(event.message) as { method?: string; params?: unknown };
      if (parsed.method === "Network.loadingFailed") failed(parsed.params);
    };
    const onPaused = (event: {
      requestId: string;
      networkId?: string;
      request: { headers: Record<string, string> };
    }) => {
      const range = event.request.headers.Range ?? event.request.headers.range ?? "";
      if (range === infoRange) {
        heldNetworkId = event.networkId;
        return;
      }
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) return;
      const start = match[1] ? Number(match[1]) : image.length - Number(match[2]);
      const end = match[1] && match[2] ? Number(match[2]) : image.length - 1;
      const slice = image.subarray(start, end + 1);
      void session
        .send("Fetch.fulfillRequest", {
          requestId: event.requestId,
          responseCode: 206,
          responseHeaders: [
            { name: "Content-Range", value: `bytes ${start}-${end}/${image.length}` },
            { name: "Content-Length", value: String(slice.length) },
          ],
          body: toBase64(slice),
        })
        .catch(() => undefined);
    };
    session.on("Target.attachedToTarget", onAttached);
    session.on("Target.receivedMessageFromTarget", onTargetMessage);
    session.on("Fetch.requestPaused", onPaused);
    try {
      await session.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: false,
      });
      await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/split-demo.dmg" }] });
      await using screen = await render(
        <BinaryViewer src="/split-demo.dmg" name="split-demo.dmg" kind="archive" />,
      );
      await vi.waitFor(
        () => expect(screen.getByRole("button", { name: "Demo.app" }).query()).not.toBeNull(),
        10_000,
      );
      await screen.getByRole("button", { name: "Demo.app" }).click();
      await screen.getByRole("button", { name: "Contents" }).click();
      await screen.getByRole("button", { name: "Info.plist" }).click();
      await vi.waitFor(() => expect(heldNetworkId).toBeDefined());
      await screen.getByRole("button", { name: "Back to archive" }).click();
      await vi.waitFor(() =>
        expect(failed).toHaveBeenCalledWith(
          expect.objectContaining({ requestId: heldNetworkId, canceled: true }),
        ),
      );
      await screen.getByRole("button", { name: "MacOS" }).click();
      await screen.getByRole("button", { name: "Demo" }).click();
      await vi.waitFor(
        () => expect(screen.container.querySelector("pre")?.textContent).toContain("#!/bin/sh"),
        10_000,
      );
    } finally {
      session.off("Target.attachedToTarget", onAttached);
      session.off("Target.receivedMessageFromTarget", onTargetMessage);
      session.off("Fetch.requestPaused", onPaused);
      await session.send("Fetch.disable");
      await session.send("Target.setAutoAttach", {
        autoAttach: false,
        waitForDebuggerOnStart: false,
        flatten: false,
      });
    }
  });

  it.each([1280])(
    "shows generated SQLite columns and retains picker focus at %i px",
    async (width) => {
      await page.viewport(width, 800);
      // sql.js cannot register custom collations, so change the index in the saved schema.
      using database = objectUrl([
        await sqliteBytes(
          "CREATE TABLE sqliteData (price INTEGER, quantity INTEGER, total INTEGER GENERATED ALWAYS AS (price * quantity) STORED, doubled INTEGER GENERATED ALWAYS AS (price * 2) VIRTUAL); INSERT INTO sqliteData(price, quantity) VALUES (7, 3); CREATE TABLE zzInventory (stock INTEGER); INSERT INTO zzInventory VALUES(42); CREATE INDEX by_price ON sqliteData(price); PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql='CREATE INDEX by_price ON sqliteData(price COLLATE natsort)' WHERE name='by_price'; PRAGMA writable_schema=OFF;",
        ),
      ]);
      try {
        await using screen = await render(
          <BinaryViewer src={database.url} name="orders.sqlite" kind="sqlite" />,
        );
        await vi.waitFor(
          () =>
            expect([...screen.container.querySelectorAll("th")].map((x) => x.textContent)).toEqual([
              "price",
              "quantity",
              "total",
              "doubled",
            ]),
          10_000,
        );
        expect([...screen.container.querySelectorAll("td")].map((x) => x.textContent)).toEqual([
          "7",
          "3",
          "21",
          "14",
        ]);
        const trigger = screen.container.querySelector<HTMLButtonElement>('[aria-label="Table"]')!;
        await act(() => trigger.focus());
        await userEvent.keyboard("{Enter}");
        await expect
          .element(page.getByRole("option", { name: "sqliteData (1 row)" }))
          .toBeVisible();
        await expect
          .element(page.getByRole("option", { name: "zzInventory (1 row)" }))
          .toBeVisible();
        // Visible options can precede the select's deferred focus transfer.
        await expect
          .element(page.getByRole("option", { name: "sqliteData (1 row)" }))
          .toHaveFocus();
        await userEvent.keyboard("{ArrowDown}");
        await expect
          .element(page.getByRole("option", { name: "zzInventory (1 row)" }))
          .toHaveFocus();
        await userEvent.keyboard("{Enter}");
        await vi.waitFor(() =>
          expect([...screen.container.querySelectorAll("td")].map((x) => x.textContent)).toEqual([
            "42",
          ]),
        );
        await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
        await userEvent.keyboard("{Enter}");
        await expect
          .element(page.getByRole("option", { name: "zzInventory (1 row)" }))
          .toBeVisible();
        await userEvent.keyboard("{Escape}");
      } finally {
        await page.viewport(1280, 800);
      }
    },
  );

  it("previews a draft SVG from a data URL, like archive images", async () => {
    const file = new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>'], {
      type: "image/svg+xml",
    });
    await using screen = await render(
      <AttachmentFilePreview
        name="logo.svg"
        mimeType="image/svg+xml"
        sizeBytes={file.size}
        file={file}
      />,
    );
    await vi.waitFor(() =>
      expect(screen.container.querySelector("img")?.getAttribute("src")).toMatch(
        /^data:image\/svg\+xml;base64,/,
      ),
    );
  });

  it("reads a draft SVG again when retry is clicked after a failed read", async () => {
    const file = new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>'], {
      type: "image/svg+xml",
    });
    const read = file.arrayBuffer.bind(file);
    const arrayBuffer = vi
      .fn<() => Promise<ArrayBuffer>>()
      .mockRejectedValueOnce(new Error("read failed"))
      .mockImplementation(read);
    Object.defineProperty(file, "arrayBuffer", { value: arrayBuffer });
    await using screen = await render(
      <AttachmentFilePreview
        name="logo.svg"
        mimeType="image/svg+xml"
        sizeBytes={file.size}
        file={file}
      />,
    );
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[role="alert"]')?.textContent).toContain(
        "The attachment is unavailable.",
      ),
    );
    await screen.getByRole("button", { name: "Try again" }).click();
    await vi.waitFor(() =>
      expect(screen.container.querySelector("img")?.getAttribute("src")).toMatch(
        /^data:image\/svg\+xml;base64,/,
      ),
    );
    expect(arrayBuffer).toHaveBeenCalledTimes(2);
  });
});

describe("large text preview recovery", () => {
  it("retains the workspace viewer across URL renewals and reloads revisions and manual refreshes", async () => {
    const { WorkspaceLargeTextPreview } = await import("./FilePreviewPanel");
    using original = objectUrl(["original\n".repeat(1000)]);
    using changed = objectUrl(["changed\n".repeat(1000)]);
    using textWorkers = recordTextWorkers();
    const { workers, indexed } = textWorkers;
    const preview = (mutation: string, key = 0) => (
      <div style={{ display: "flex", flexDirection: "column", height: 400, width: 600 }}>
        <WorkspaceLargeTextPreview
          key={key}
          environmentId={EnvironmentId.make("test")}
          threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
          absolutePath="/repo/large.txt"
          draftCwd={null}
          name="large.txt"
          delimiter={null}
          markdownCwd={null}
          copyContents={{ current: null }}
          preview=""
          // Past the highlighted-source cap, so the worker-backed viewer under test renders.
          sizeBytes={128 * 1024 * 1024}
          workspaceMutationId={mutation}
          revealLine={null}
          revealRequestId={0}
          wordWrap
        />
      </div>
    );
    const state = (url: string, fileRevision?: string) =>
      assetUrlState.mockReturnValue({
        _tag: "Success",
        url,
        expiresAt: Date.now() + 3_600_000,
        ...(fileRevision === undefined ? {} : { fileRevision }),
      });
    refresh.mockResolvedValue(`${original.url}#renewed`);
    state(`${original.url}#initial`, "one");
    await using screen = await render(preview("first"));
    await vi.waitFor(() => expect(workers).toHaveLength(1));
    await waitForText(screen, "original");
    // A cold worker can take longer than waitFor allows to load and index on CI.
    await indexed[0];
    await waitForText(screen, "1,000 lines");
    // The prefetched first screen paints before the worker starts, so wait for the worker itself.
    const expectReload = async (element: ReactElement, workerCount: number, text: string) => {
      await screen.rerender(element);
      await vi.waitFor(() => expect(workers).toHaveLength(workerCount));
      await waitForText(screen, text);
    };
    const viewport = scrollViewport(screen);
    await wheel(viewport, 250);
    await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
    const scrollTop = viewport.scrollTop;
    state(`${original.url}#renewed`, "one");
    await screen.rerender(preview("unrelated-command"));
    expect(screen.container.querySelector('[tabindex="0"]')).toBe(viewport);
    expect(viewport.scrollTop).toBe(scrollTop);
    expect(workers).toHaveLength(1);
    state(`${changed.url}#updated`, "two");
    await expectReload(preview("file-edit"), 2, "changed");
    await expectReload(preview("file-edit", 1), 3, "changed");
    state(`${original.url}#legacy`);
    await expectReload(preview("legacy-edit", 1), 4, "original");
    // Without a connection a failure says nothing about the file, so it stays open.
    assetUrlState.mockReturnValue({ _tag: "Failure" });
    await screen.rerender(preview("legacy-edit", 1));
    expect(screen.container.textContent).toContain("original");

    assetUrlState.mockReturnValue({ _tag: "Failure", reason: "missing-file-access" });
    await screen.rerender(preview("legacy-edit", 1));
    expect(screen.container.textContent).toContain("Unable to load file preview.");
    refresh.mockClear();
    refresh.mockImplementation(async () => {
      state(`${changed.url}#retried`);
      return changed.url;
    });
    await screen.getByRole("button", { name: "Try again" }).click();
    expect(refresh).toHaveBeenCalledOnce();
    await screen.rerender(preview("legacy-edit", 1));
    await waitForText(screen, "changed");
    expect(screen.container.querySelector('[role="alert"]')).toBeNull();

    // A download that failed with the connection starts again once it is back.
    const alert = () => screen.container.querySelector('[role="alert"]');
    state("blob:gone", "three");
    await screen.rerender(preview("cut", 1));
    await vi.waitFor(() => expect(alert()).not.toBeNull());
    assetUrlState.mockReturnValue({ _tag: "Loading" });
    await screen.rerender(preview("cut", 1));
    expect(alert()).not.toBeNull();
    state(`${original.url}#reconnected`, "three");
    await screen.rerender(preview("cut", 1));
    await waitForText(screen, "original");
    expect(alert()).toBeNull();
  });

  it("reloads page 1 after the first worker meta reports fewer than a full page", async () => {
    const src = "https://example.test/gb18030-chunked.txt";
    const encoder = new TextEncoder();
    const gbWord = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]);
    const encodeLine = (index: number) => {
      const prefix = encoder.encode(`row-${String(index).padStart(3, "0")} `);
      const line = new Uint8Array(prefix.length + gbWord.length * 12 + 1);
      line.set(prefix);
      for (let i = 0; i < 12; i++) line.set(gbWord, prefix.length + i * gbWord.length);
      line[line.length - 1] = 0x0a;
      return line;
    };
    const concat = (parts: Uint8Array[]) => {
      const total = parts.reduce((sum, part) => sum + part.length, 0);
      const out = new Uint8Array(total);
      let offset = 0;
      for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
      }
      return out;
    };
    const firstChunk = concat(Array.from({ length: 10 }, (_, i) => encodeLine(i)));
    const secondChunk = concat(Array.from({ length: 110 }, (_, i) => encodeLine(i + 10)));
    const full = concat([firstChunk, secondChunk]);
    const realFetch = globalThis.fetch.bind(globalThis);
    using _fetch = stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) !== src) return realFetch(input, init);
        return new Response(full, {
          status: 206,
          headers: {
            "content-length": String(full.length),
            "content-range": `bytes 0-${full.length - 1}/${full.length}`,
          },
        });
      }),
    );
    const workerUrls: string[] = [];
    const NativeWorker = Worker;
    let firstMetaSeen = false;
    let indexed = false;
    using _worker = stubGlobal(
      "Worker",
      class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          const target = String(url);
          const wrapperUrl = URL.createObjectURL(
            new Blob(
              [
                `const queued = [];
const forward = (event) => queued.push(event);
self.addEventListener("message", forward);
const realFetch = self.fetch.bind(self);
const firstChunk = new Uint8Array(${JSON.stringify([...firstChunk])});
const secondChunk = new Uint8Array(${JSON.stringify([...secondChunk])});
self.fetch = async (input, init) => {
  if (String(input) !== ${JSON.stringify(src)}) return realFetch(input, init);
  let sent = 0;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (sent === 0) controller.enqueue(firstChunk);
        else if (sent === 1) controller.enqueue(secondChunk);
        else controller.close();
        sent++;
      },
    }),
    {
      status: 200,
      headers: { "content-length": String(firstChunk.length + secondChunk.length) },
    },
  );
};
await import(${JSON.stringify(target)});
self.removeEventListener("message", forward);
for (const event of queued) self.dispatchEvent(new MessageEvent("message", { data: event.data }));`,
              ],
              { type: "text/javascript" },
            ),
          );
          workerUrls.push(wrapperUrl);
          super(wrapperUrl, options);
          this.addEventListener("message", (event: MessageEvent<TextPreviewResult>) => {
            if (event.data.type !== "meta") return;
            if (!firstMetaSeen && event.data.count <= 32) firstMetaSeen = true;
            if (event.data.complete) indexed = true;
          });
        }
      },
    );
    try {
      await using screen = await render(
        <div style={{ display: "flex", flexDirection: "column", height: 400, width: 600 }}>
          <LargeTextViewer name="gb18030-chunked.txt" src={src} delimiter={null} />
        </div>,
      );
      await vi.waitFor(() => expect(firstMetaSeen && indexed).toBe(true), { timeout: 10_000 });
      await vi.waitFor(() => expect(screen.container.textContent).toContain("120 lines"));
      const viewport = screen.container.querySelector<HTMLElement>('[tabindex="0"]')!;
      await act(() => {
        viewport.scrollTop = 32 * 29;
        viewport.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      await vi.waitFor(() => {
        const row = screen.container.querySelector('[data-preview-row="32"]')?.textContent ?? "";
        expect(row).toContain("row-032 ");
        expect(row).toContain("中文");
        expect(row).not.toContain("\uFFFD");
      });
    } finally {
      for (const workerUrl of workerUrls) URL.revokeObjectURL(workerUrl);
    }
  });
});
describe("standalone Mermaid previews", () => {
  it.each([
    'A@{ "img": "//attacker.invalid/pixel.png" }',
    'A["<img src=//attacker.invalid/pixel.png>"]',
  ])("rejects resource syntax before Mermaid lays out %s", async (node) => {
    using imageSource = vi
      .spyOn(HTMLImageElement.prototype, "src", "set")
      .mockImplementation(() => {});
    await using screen = await render(<MermaidFilePreview text={`flowchart LR\n${node}`} />);
    // The first case loads the Mermaid viewer chunk, which can take over a second on a slow runner.
    await vi.waitFor(
      () =>
        expect(screen.container.querySelector('[role="alert"]')?.textContent).toContain(
          "Show Mermaid source",
        ),
      { timeout: 10_000 },
    );
    expect(imageSource).not.toHaveBeenCalled();
    expect(screen.container.querySelector("svg")).toBeNull();
  });
});

describe("document output sanitization", () => {
  it("preserves table content and raster data while removing scripts and network resources", () => {
    const wrapped = "data:image/png;base64,iVBORw0K\nGgo=\n";
    const html = sanitizeDocumentHtml(
      `<script>alert(1)</script><style>@import "https://example.com/style.css";</style><iframe src="https://example.com"></iframe><img src="https://example.com/tracker.png" onerror="alert(1)"><img src="data:image/svg+xml;base64,PHN2Zz4=\n"><img src="data:image/png;base64,iVBORw0KGgo\u00a0="><img src="data:image/png;base64,iVBORw0KGgo="><img src="${wrapped}"><table><tr><td>Research</td></tr></table><ol start="5" reversed="" type="i"><li value="4">Step</li></ol><ul data-odf-unmarked><li>Note</li></ul><ul><li data-odf-bullet="☑">Task</li></ul><div hidden>Parameters</div><div style="display:none">xarray.Dataset</div><p style="color:red">After</p><a href="https://example.com">Results</a>`,
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("ul[data-odf-unmarked] > li")?.textContent).toBe("Note");
    expect(doc.querySelector("td")?.textContent).toBe("Research");
    expect(doc.querySelector("ol")?.outerHTML).toBe(
      '<ol start="5" reversed="" type="i"><li value="4">Step</li></ol>',
    );
    expect(doc.querySelector('li[data-odf-bullet="☑"]')?.textContent).toBe("Task");
    expect([...doc.querySelectorAll("[hidden]")].map((element) => element.textContent)).toEqual([
      "Parameters",
      "xarray.Dataset",
    ]);
    expect(doc.querySelector("[style]")).toBeNull();
    expect([...doc.images].map((image) => image.getAttribute("src"))).toEqual([
      "data:image/png;base64,iVBORw0KGgo=",
      wrapped.trim(),
    ]);
    expect(doc.querySelector("script,style,iframe,a,[onerror]")).toBeNull();
    expect(html).not.toContain("https://");
  });
});

it("numbers a decimal ODT list in decimal inside a Roman-numbered item", async () => {
  await using screen = await render(
    <DocumentPages
      html={`<ol type="i"><li data-odf-prefix="(" data-odf-suffix=")" data-odf-format="i"><p>Outer</p><ol><li data-odf-prefix="" data-odf-suffix=")" data-odf-format="1"><p>Inner</p></li></ol></li></ol>`}
      name="Lists"
      output
    />,
  );
  const frame = screen.container.querySelector("iframe")!;
  const item = (format: string) =>
    frame.contentDocument?.querySelector(`li[data-odf-format="${format}"]`);
  await vi.waitFor(() => expect(item("1")).toBeTruthy());
  const counter = (format: string) =>
    frame.contentWindow!.getComputedStyle(item(format)!).getPropertyValue("--odf-counter");
  expect(counter("i")).toBe("lower-roman");
  expect(counter("1")).toBe("decimal");
});

it("grows a wide output by the horizontal scrollbar its frame paints", async () => {
  const cells = "<td>wide column</td>".repeat(60);
  await using screen = await render(
    <div style={{ width: 900 }}>
      <DocumentPages html={`<table><tr>${cells}</tr></table>`} name="Output" output />
    </div>,
  );
  const frame = screen.container.querySelector("iframe")!;
  const body = () => frame.contentDocument!.body;
  const height = (scrollbar: number) =>
    `${Math.ceil(body().getBoundingClientRect().height) + scrollbar}px`;
  await vi.waitFor(() => expect(body().querySelector("table")).not.toBeNull());
  await vi.waitFor(() => expect(frame.style.height).toBe(height(0)));
  // Headless Chromium hides scrollbars; stand in for a classic one taking 10px of the frame.
  const view = frame.contentWindow!;
  Object.defineProperty(frame.contentDocument!.documentElement, "clientHeight", {
    get: () => view.innerHeight - 10,
  });
  // Wider than the body's 860px cap, so only the root element resizes.
  frame.parentElement!.style.width = "1000px";
  await vi.waitFor(() => expect(frame.style.height).toBe(height(10)));
});

it("cancels a sent video's pending download when its preview closes", async () => {
  const session = cdp();
  const paused = vi.fn<(event: { networkId?: string }) => void>();
  const failed = vi.fn();
  session.on("Fetch.requestPaused", paused);
  session.on("Network.loadingFailed", failed);
  await session.send("Network.enable");
  refresh.mockReset().mockResolvedValue("/pending-attachment.mp4");
  try {
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/pending-attachment.mp4" }] });
    await using screen = await render(
      <AttachmentFilePreview
        name="clip.mp4"
        mimeType="video/mp4"
        sizeBytes={1_000_000}
        asset={{ environmentId: EnvironmentId.make("test"), attachmentId: "clip" }}
      />,
    );
    await vi.waitFor(() => expect(paused).toHaveBeenCalledTimes(1), 10_000);
    const requestId = paused.mock.calls[0]![0].networkId;
    expect(requestId).toBeDefined();
    await screen.unmount();
    await vi.waitFor(() =>
      expect(failed).toHaveBeenCalledWith(expect.objectContaining({ requestId, canceled: true })),
    );
  } finally {
    session.off("Fetch.requestPaused", paused);
    session.off("Network.loadingFailed", failed);
    await session.send("Fetch.disable");
    await session.send("Network.disable");
  }
});

it("keeps an open attachment through fresh asset objects and a dropped connection", async () => {
  using text = objectUrl(["open text"]);
  refresh.mockReset().mockResolvedValue(text.url);
  const preview = () => (
    <AttachmentFilePreview
      name="report.txt"
      mimeType="text/plain"
      sizeBytes={9}
      asset={{ environmentId: EnvironmentId.make("test"), attachmentId: "report" }}
    />
  );
  await using screen = await render(preview());
  await expect.element(screen.getByText("open text")).toBeVisible();
  // FilePreviewPanel rebuilds `asset` when an agent command completes.
  await screen.rerender(preview());
  expect(refresh).toHaveBeenCalledTimes(1);
  // Losing the route gives the real hook a new callback that has no URL to give.
  refreshers = new WeakMap();
  refresh.mockResolvedValue(null);
  await screen.rerender(preview());
  await expect.element(screen.getByText("open text")).toBeVisible();
});

it("keeps an open HTML page while disconnected and loads it again after reconnecting", async () => {
  const [first, second] = ["first", "second"].map((text) =>
    URL.createObjectURL(new Blob([text], { type: "text/html" })),
  );
  refresh.mockReset().mockResolvedValue(first!);
  const preview = () => (
    <AttachmentFilePreview
      name="report.html"
      mimeType="text/html"
      sizeBytes={5}
      asset={{ environmentId: EnvironmentId.make("test"), attachmentId: "page" }}
    />
  );
  const sources = (screen: Screen) =>
    [...screen.container.querySelectorAll("iframe")].map((frame) => frame.src);
  try {
    await using screen = await render(preview());
    await vi.waitFor(() => expect(sources(screen)).toEqual([first]));
    refreshers = new WeakMap();
    refresh.mockResolvedValue(null);
    await screen.rerender(preview());
    expect(sources(screen)).toEqual([first]);
    refreshers = new WeakMap();
    refresh.mockResolvedValue(second!);
    await screen.rerender(preview());
    await vi.waitFor(() => expect(sources(screen)).toEqual([second]));
  } finally {
    URL.revokeObjectURL(first!);
    URL.revokeObjectURL(second!);
  }
});

it("stays in HTML source mode when the file cannot be decoded", async () => {
  const file = new File(["<p>hello</p>\0"], "page.html", { type: "text/html" });
  await using screen = await render(
    <AttachmentFilePreview
      name={file.name}
      mimeType={file.type}
      sizeBytes={file.size}
      file={file}
    />,
  );
  await screen.getByRole("button", { name: "Show HTML source" }).click();
  await expect.element(screen.getByText("No preview for this file")).toBeVisible();
  expect(screen.container.querySelector("iframe")).toBeNull();
  await screen.getByRole("button", { name: "Show rendered page" }).click();
  await vi.waitFor(() => expect(screen.container.querySelector("iframe")).not.toBeNull());
});

it.each([
  ["NOTICE.doc", "application/octet-stream"],
  ["report.xls", "application/vnd.ms-excel"],
] as const)("keeps binary %s out of the text viewer", async (name, mimeType) => {
  // Word and Excel both use the OLE compound file header.
  const header = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
  const file = new File([header], name, { type: mimeType });
  await using screen = await render(fileAttachment(name, file, mimeType));
  await expect.element(screen.getByText("No preview for this file")).toBeVisible();
  expect(screen.getByRole("button", { name: "Copy contents" }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Try again" }).query()).toBeNull();
});

it.each(["draft", "thread"] as const)(
  "reads an unknown-size %s workspace file instead of treating it as empty",
  async (source) => {
    refresh.mockResolvedValue("https://example.test/binary.txt");
    using _fetch = stubGlobal(
      "fetch",
      vi.fn(async () => new Response("invalid\0text")),
    );
    await using screen = await render(
      <AttachmentFilePreview
        name="binary.txt"
        mimeType="application/octet-stream"
        sizeBytes={0}
        asset={{
          environmentId: EnvironmentId.make("test"),
          resource:
            source === "draft"
              ? { _tag: "draft-workspace-file", cwd: "/repo", path: "/repo/binary.txt" }
              : { _tag: "media-file", threadId: ThreadId.make("test"), path: "/repo/binary.txt" },
        }}
      />,
      { locale: "de" },
    );
    await expect.element(screen.getByText("Diese Datei enthält Binärdaten.")).toBeVisible();
    expect(fetch).toHaveBeenCalled();
  },
);

it("lays a long right-to-left attachment name out right to left in the header", async () => {
  const name = "تقرير المبيعات للربع الأول من السنة المالية الحالية مع ملاحظات الفريق.txt";
  const file = new Blob(["hello\n"], { type: "text/plain" });
  await using screen = await render(
    <div style={{ display: "flex", width: 360 }}>
      <AttachmentFilePreview name={name} mimeType="text/plain" sizeBytes={file.size} file={file} />
    </div>,
  );
  const title = screen.container.querySelector<HTMLElement>('[aria-current="page"]')!;
  expect(title.textContent).toBe(name);
  // The name is cut, so its direction decides which end stays visible.
  expect(title.scrollWidth).toBeGreaterThan(title.clientWidth);
  expect(getComputedStyle(title).direction).toBe("rtl");
});

it("refreshes authorization and retries a failed streamed attachment", async () => {
  using bad = objectUrl(["invalid\0text"]);
  using good = objectUrl(["recovered text\n"]);
  refresh
    .mockReset()
    .mockRejectedValueOnce(new Error("The attachment is unavailable."))
    .mockResolvedValueOnce(bad.url)
    .mockResolvedValue(good.url);
  await using screen = await render(
    <AttachmentFilePreview
      name="retry.txt"
      mimeType="text/plain"
      sizeBytes={2_000_000}
      asset={{ environmentId: EnvironmentId.make("test"), attachmentId: "retry" }}
    />,
  );
  await expect
    .element(screen.getByText("The attachment is unavailable.", { exact: true }))
    .toBeVisible();
  expect(screen.container.querySelector('button[aria-label="Copy contents"]')).toBeNull();

  await screen.getByRole("button", { name: "Try again" }).click();
  // A cold large-text worker can take longer than waitFor's default to boot on CI.
  await waitForText(screen, "This file contains binary data.", 10_000);
  await act(() =>
    screen.container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(),
  );
  await waitForText(screen, "recovered text");
  await expect.element(screen.getByRole("button", { name: "Copy contents" })).toBeVisible();
  expect(refresh).toHaveBeenCalledTimes(3);
});

it("reports a denied clipboard write when copying an attached file's contents", async () => {
  const file = new File(["attached notes\n"], "notes.txt", { type: "text/plain" });
  await using screen = await render(
    <ToastProvider timeout={0}>
      <AttachmentFilePreview
        name="notes.txt"
        mimeType="text/plain"
        sizeBytes={file.size}
        file={file}
      />
    </ToastProvider>,
  );
  using write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValue(new DOMException("Write permission denied.", "NotAllowedError"));
  using _execCommand = vi.spyOn(document, "execCommand").mockReturnValue(false);
  await screen.getByRole("button", { name: "Copy contents" }).click();
  await expect.element(page.getByText("Could not copy file")).toBeVisible();
  expect(write).toHaveBeenCalledWith("attached notes\n");
  expect(screen.getByRole("button", { name: "Copied" }).query()).toBeNull();
});

it("copies every indexed line rather than the mounted preview rows", async () => {
  const text = Array.from({ length: 10_000 }, (_, i) => `line-${i}`).join("\n");
  const copyContents = { current: null as (() => Promise<string>) | null };
  await using screen = await render(
    <LargeTextViewer name="whole.txt" text={text} delimiter={null} copyContents={copyContents} />,
  );
  await waitForText(screen, "line-0");
  // Copy rejects until the worker finishes indexing, which a cold worker can delay past waitFor's default on CI.
  await vi.waitFor(async () => expect(await copyContents.current!()).toBe(text), {
    timeout: 10_000,
  });
  const first = copyContents.current!();
  await expect(copyContents.current!()).rejects.toThrow("Another copy is in progress.");
  expect(await first).toBe(text);
  expect(await copyContents.current!()).toBe(text);
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();
});

it("keeps blank lines when copying selected lines of a text preview", async () => {
  const text = "first\n\nthird\n\n\n\tsixth\n";
  await using screen = await render(
    <div className="flex h-96 w-[700px]">
      <LargeTextViewer name="notes.log" text={text} delimiter={null} />
    </div>,
  );
  const line = (index: number) => {
    const node = screen.container.querySelector(`[data-preview-row="${index}"]`)?.lastElementChild;
    if (!node?.firstChild) throw new Error(`Line ${index + 1} is not on the page`);
    return node.firstChild;
  };
  await vi.waitFor(() => line(5));
  const selection = document.getSelection()!;
  selection.setBaseAndExtent(line(0), 0, line(5), 6);
  expect(selection.toString()).toBe("first\n\nthird\n\n\n\tsixth");
});

it("copies offscreen CSV rows with Select All on a non-Latin layout", async () => {
  const text = "name,count\n" + Array.from({ length: 500 }, (_, i) => `item,${i}`).join("\n");
  await using screen = await render(<LargeTextViewer name="items.csv" text={text} delimiter="," />);
  const table = await vi.waitFor(() => {
    const node = screen.container.querySelector('[role="table"]');
    expect(node).not.toBeNull();
    return node!;
  });
  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  const init = { bubbles: true, cancelable: true, code: "KeyA", ...mod };
  // On AZERTY this physical key types Q and must not select the file.
  expect(table.dispatchEvent(new KeyboardEvent("keydown", { ...init, key: "q" }))).toBe(true);
  table.dispatchEvent(new KeyboardEvent("keydown", { ...init, key: "ф" }));
  const clipboardData = new DataTransfer();
  const copy = new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData });
  expect(table.dispatchEvent(copy)).toBe(false);
  expect(clipboardData.getData("text/plain")).toBe(text);
});

it("copies selected CSV cells as rows and columns", async () => {
  const lines = [
    "name,city,note",
    'Ann,,"tab\there"',
    'Bob,Rome,"say ""hi""\nbye"',
    "שלום,=1+1,-5",
    "-1 item,-1:30,-5%",
    ...Array.from({ length: 300 }, (_, i) => `n${i + 5},c,d`),
  ];
  await using screen = await render(
    <div className="flex h-96 w-[700px]">
      <LargeTextViewer name="people.csv" text={lines.join("\n")} delimiter="," />
      <div className="invisible">another open file</div>
      <p>after</p>
    </div>,
  );
  const cell = (row: number, column: number, container = screen.container) => {
    const line = row ? `[data-preview-row="${row}"]` : '[role="row"]:not([data-preview-row])';
    const node = container.querySelector(`${line} [aria-colindex="${column}"]`);
    if (!node) throw new Error(`Cell ${row}:${column} is not on the page`);
    return node;
  };
  await vi.waitFor(() => cell(3, 3));
  /** What Copy writes for the selection, or null when the browser copies itself. */
  const copySelection = (start: Element) => {
    const clipboardData = new DataTransfer();
    const event = new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData });
    return start.dispatchEvent(event) ? null : clipboardData.getData("text/plain");
  };
  const copy = (from: [Element, number], to: [Element, number]) => {
    const point = ([node, offset]: [Element, number]) => [node.firstChild ?? node, offset] as const;
    document.getSelection()!.setBaseAndExtent(...point(from), ...point(to));
    return copySelection(from[0]);
  };
  expect(copy([cell(0, 1), 0], [cell(3, 3), 2])).toBe(
    'name\tcity\tnote\r\nAnn\t\t"tab\there"\r\nBob\tRome\t"say ""hi""\nbye"\r\nשלום\t\'=1+1\t-5',
  );
  // A half-selected cell gives its selected half, and the first row keeps its columns.
  expect(copy([cell(2, 2), 2], [cell(3, 1), 2])).toBe('\tme\t"say ""hi""\nbye"\r\nשל');
  // Only a plain signed number goes without the apostrophe.
  expect(copy([cell(4, 1), 0], [cell(4, 3), 3])).toBe("'-1 item\t-1:30\t-5%");
  // Text selected past the table stays the browser's; a drag that overshoots without any does not.
  const after = screen.container.querySelector("p")!;
  expect(copy([cell(4, 2), 0], [after, 5])).toBeNull();
  expect(copy([cell(0, 1), 0], [after, 0])).toMatch(/^name\tcity\tnote\r\nAnn\t/);
  // One cell stays the browser's: a drag inside it, and a triple click that ends in the next cell.
  expect(copy([cell(2, 1), 0], [cell(2, 1), 2])).toBeNull();
  expect(copy([cell(2, 1), 0], [cell(2, 2), 0])).toBeNull();

  const scroller = screen.container.querySelector<HTMLElement>("[aria-keyshortcuts]")!;
  await vi.waitFor(() => {
    scroller.scrollTop = 100 * 29;
    expect(cell(101, 1).textContent).toBe("n101");
  });
  // The rows between the header and the first one on the page are gone, so the header goes too.
  const mounted = [...screen.container.querySelectorAll<HTMLElement>("[data-preview-row]")];
  const first = Number(mounted[0]!.dataset.previewRow);
  expect(first).toBeLessThan(102);
  expect(copy([cell(0, 1), 0], [cell(102, 3), 1])).toBe(
    Array.from({ length: 103 - first }, (_, i) => `n${first + i}\tc\td`).join("\r\n"),
  );

  const row = (r: number, from = 1, to = 10) =>
    Array.from({ length: to - from + 1 }, (_, i) => `r${r}c${from + i}`);
  await using wide = await render(
    <div className="flex h-96 w-[560px]">
      <LargeTextViewer
        name="wide.csv"
        text={[0, 1, 2, 3].map((r) => row(r).join(",")).join("\n")}
        delimiter=","
      />
    </div>,
  );
  const start = await vi.waitFor(() => cell(1, 2, wide.container));
  // Values before the first selected cell were not selected, so they paste as blanks.
  expect(copy([cell(1, 3, wide.container), 0], [cell(2, 4, wide.container), 4])).toBe(
    [["", "", ...row(1, 3)], row(2, 1, 4)].map((cells) => cells.join("\t")).join("\r\n"),
  );
  document.getSelection()!.collapse(start.firstChild, 0);
  const sideways = start.closest('[role="table"]')!.parentElement!;
  sideways.scrollLeft = 10_000;
  const end = await vi.waitFor(() => cell(3, 9, wide.container));
  document.getSelection()!.extend(end.firstChild!, 4);
  // The browser moved the start when its cell scrolled out of view, so it copies what it highlights.
  expect(copySelection(end)).toBeNull();
  sideways.scrollLeft = 0;
  expect(copySelection(await vi.waitFor(() => cell(2, 1, wide.container)))).toBeNull();

  // A row whose values are still loading must not paste as an empty one, so the browser copies.
  using _unanswered = vi.spyOn(Worker.prototype, "postMessage").mockReturnValue();
  scroller.scrollTop = 120 * 29;
  await vi.waitFor(() => cell(128, 2));
  expect([cell(127, 1).textContent, cell(128, 1).textContent]).toEqual(["n127", ""]);
  expect(copy([cell(126, 1), 0], [cell(128, 2), 0])).toBeNull();
});

it.each([
  ["two.csv", "text/csv"],
  ["report.CSV", "application/vnd.ms-excel"],
] as const)("labels the counts of %s in the status line", async (name, mimeType) => {
  const file = new Blob(["name,count\nAda,1\nGrace,2\n"], { type: mimeType });
  await using screen = await render(fileAttachment(name, file, mimeType));
  const status = () => screen.container.querySelector('[role="status"]')?.textContent ?? "";
  // A cold large-text worker can take longer than waitFor's default to boot on CI.
  await vi.waitFor(() => expect(status()).toMatch(/ [KM]?B$/), { timeout: 10_000 });
  expect(status()).toContain("2 rows · 2 columns ·");
});

it.each(["archive"] as const)("reauthorizes and retries a failed %s attachment", async (kind) => {
  using bad = objectUrl(["invalid"]);
  const bytes =
    kind === "archive"
      ? new Uint8Array(
          await new JSZip().file("recovered.txt", "ok").generateAsync({ type: "uint8array" }),
        )
      : await sqliteBytes(
          "CREATE TABLE recovered (value TEXT); INSERT INTO recovered VALUES('retry succeeded')",
        );
  using good = objectUrl([bytes]);
  refresh.mockReset().mockResolvedValueOnce(bad.url).mockResolvedValue(good.url);
  await using screen = await render(
    <AttachmentFilePreview
      name={kind === "archive" ? "retry.zip" : "retry.sqlite"}
      mimeType="application/octet-stream"
      sizeBytes={bytes.length}
      asset={{ environmentId: EnvironmentId.make("test"), attachmentId: "retry" }}
    />,
  );
  await vi.waitFor(
    () => expect(screen.container.querySelector('[role="alert"] button')).not.toBeNull(),
    10_000,
  );
  await act(() =>
    screen.container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(),
  );
  await waitForText(screen, kind === "archive" ? "recovered.txt" : "retry succeeded", 10_000);
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("toggles a Mermaid attachment between diagram and source through the lazy preview", async () => {
  const text = "flowchart LR\nA --> B";
  const file = new Blob([text], { type: "text/vnd.mermaid" });
  await using screen = await render(fileAttachment("diagram.mmd", file));
  // Wait for the renderer's lazy chunk before checking its mounted SVG.
  const pele = await import("pele/lazy");
  await pele.load("flowchart");
  // The first laid-out diagram can take over a second on a slow runner.
  await vi.waitFor(
    () => expect(screen.container.querySelector("[data-markdown-mermaid] svg path")).not.toBeNull(),
    { timeout: 10_000 },
  );
  await screen.getByRole("button", { name: "Expand diagram" }).click();
  await vi.waitFor(() => {
    const image = document.querySelector<HTMLImageElement>('[role="dialog"] img');
    expect(image?.alt).toBe("Mermaid diagram");
    expect(image?.naturalWidth).toBeGreaterThan(0);
  });
  await page.getByRole("button", { name: "Close image preview" }).click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  await screen.getByRole("button", { name: "Show Mermaid source" }).click();
  await vi.waitFor(() => expect(screen.container.querySelector("pre")?.textContent).toBe(text));
  await screen.getByRole("button", { name: "Show rendered diagram" }).click();
  await vi.waitFor(() =>
    expect(screen.container.querySelector("[data-markdown-mermaid] svg path")).not.toBeNull(),
  );
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();
});

it("finds text in a rendered Markdown attachment while focus is on the panel header", async () => {
  const file = new Blob(
    [
      "# Notes\n\nThe **quarter**master signs.\n\nA second quartermaster waits.\n\nQuartermaster.\n",
    ],
    { type: "text/markdown" },
  );
  await using screen = await render(
    <div data-preview-panel-mode="inline">
      <AttachmentFilePreview
        name="notes.md"
        mimeType={file.type}
        sizeBytes={file.size}
        file={file}
      />
    </div>,
  );
  await expect.element(screen.getByText("A second quartermaster waits.")).toBeVisible();
  // Where focus is after "Show rendered markdown": on the header, outside the rendered text.
  (screen.getByRole("button", { name: "Show markdown source" }).element() as HTMLElement).focus();
  await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");
  const find = screen.getByRole("searchbox", { name: "Find in file" });
  await expect.element(find).toHaveFocus();
  const marked = () => document.querySelector("[data-file-find-highlights]");
  // Whitespace-only queries do not start a search, paint space highlights, or show a count.
  await userEvent.keyboard("   ");
  expect(screen.container.querySelector('[role="status"]')).toBeNull();
  expect(marked()).toBeNull();
  expect(CSS.highlights.get("t3-file-find")?.size ?? 0).toBe(0);
  await expect.element(screen.getByRole("button", { name: "Next match" })).toBeDisabled();
  // The first match starts in bold text and ends outside it.
  await find.fill("quartermaster");
  await expect.element(screen.getByRole("status")).toHaveTextContent("1/3");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("status")).toHaveTextContent("2/3");
  // The match styles in index.css apply only under this marker.
  expect(marked()?.textContent).toContain("A second quartermaster waits.");
  // Literal leading/trailing spaces on meaningful queries exclude the standalone "Quartermaster." match.
  await find.fill(" quartermaster");
  await expect.element(screen.getByRole("status")).toHaveTextContent("1/2");
  await find.fill("quartermaster ");
  await expect.element(screen.getByRole("status")).toHaveTextContent("1/2");
  await find.fill(" ");
  await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
  expect(marked()).toBeNull();
  expect(CSS.highlights.get("t3-file-find")?.size ?? 0).toBe(0);
  await expect.element(screen.getByRole("button", { name: "Next match" })).toBeDisabled();
  await find.fill("quartermaster");
  await expect.element(screen.getByRole("status")).toHaveTextContent("1/3");
  // Finding again from a step button must not make that soon-unmounted button the return target.
  await userEvent.click(screen.getByRole("button", { name: "Next match" }));
  await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");
  await expect.element(find).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(find).not.toBeInTheDocument();
  expect(marked()).toBeNull();
  await expect.element(screen.getByRole("button", { name: "Show markdown source" })).toHaveFocus();
});

it("pages a rendered Markdown attachment with Space and Shift+Space instead of typing into the composer", async () => {
  const file = new Blob(
    [Array.from({ length: 40 }, (_, i) => `## Section ${i + 1}\n\nText.\n`).join("\n")],
    { type: "text/markdown" },
  );
  const typed: string[] = [];
  const redirect = (event: KeyboardEvent) => {
    if (!shouldTypeToFocusComposer(event)) return;
    event.preventDefault();
    typed.push(event.key);
  };
  await using screen = await render(
    <div data-preview-panel-mode="inline" className="flex h-[400px]">
      <AttachmentFilePreview
        name="long.md"
        mimeType={file.type}
        sizeBytes={file.size}
        file={file}
      />
    </div>,
  );
  window.addEventListener("keydown", redirect, true);
  using _redirect = {
    [Symbol.dispose]: () => window.removeEventListener("keydown", redirect, true),
  };
  await expect.element(screen.getByText("Section 1", { exact: true })).toBeVisible();
  const scroller = screen.container
    .querySelector<HTMLElement>("[data-markdown-find-row]")!
    .closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  await userEvent.click(screen.getByText("Section 1", { exact: true }));
  // Space pages with a smooth scroll; a key pressed mid-animation stops short of the edge.
  const settled = new Promise((resolve) =>
    scroller.addEventListener("scrollend", resolve, { once: true }),
  );
  await userEvent.keyboard(" ");
  expect(typed).toEqual([]);
  await settled;
  const paged = scroller.scrollTop;
  expect(paged).toBeGreaterThan(0);
  await userEvent.keyboard("{Shift>} {/Shift}");
  await vi.waitFor(() => expect(scroller.scrollTop).toBeLessThan(paged));
  // Only the paging keys stay with the preview; other text still goes to the composer.
  await userEvent.keyboard("a");
  expect(typed).toEqual(["a"]);
});

// Builds WorkspaceBrowserPreview elements for a file seen by a thread of the "/repo" workspace.
async function workspaceBrowserPreview(threadId = "test") {
  const { WorkspaceBrowserPreview } = await import("./FilePreviewPanel");
  const environmentId = EnvironmentId.make("test");
  return (props: {
    absolutePath: string;
    title: string;
    refreshRevision?: number;
    workspaceMutationId: string | null;
  }) => (
    <WorkspaceBrowserPreview
      environmentId={environmentId}
      threadRef={{ environmentId, threadId: ThreadId.make(threadId) }}
      draft={false}
      workspaceRoot="/repo"
      {...props}
    />
  );
}

it("keeps a workspace PDF open across URL renewals and reloads it when the file changes", async () => {
  const workspacePreview = await workspaceBrowserPreview();
  using _native = vi.spyOn(navigator, "pdfViewerEnabled", "get").mockReturnValue(true);
  using originalPdf = objectUrl(new Blob(["%PDF-1.4"], { type: "application/pdf" }));
  using editedPdf = objectUrl(new Blob(["%PDF-1.4 edited"], { type: "application/pdf" }));
  const original = originalPdf.url;
  const edited = editedPdf.url;
  const preview = (mutation: string) =>
    workspacePreview({
      absolutePath: "/repo/planning.pdf",
      title: "Planning PDF",
      workspaceMutationId: mutation,
    });
  grantAssetUrl(`${original}#initial`, { fileRevision: "one" });
  await using screen = await render(preview("first"));
  const opened = screen.container.querySelector("iframe");
  expect(opened?.src.startsWith(original)).toBe(true);

  // An agent command renews the signed URL but leaves the file alone.
  grantAssetUrl(`${original}#renewed`, { fileRevision: "one" });
  await screen.rerender(preview("second"));
  expect(assetUrlState).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), "second");
  expect(screen.container.querySelector("iframe")).toBe(opened);

  grantAssetUrl(edited, { fileRevision: "two" });
  await screen.rerender(preview("third"));
  const reloaded = screen.container.querySelector("iframe");
  expect(reloaded).not.toBe(opened);
  expect(reloaded?.src.startsWith(edited)).toBe(true);

  // Servers without revisions hold the preview back until a fresh grant arrives.
  grantAssetUrl(`${edited}#stale`, { waiting: true });
  await screen.rerender(preview("fourth"));
  expect(screen.container.querySelector("iframe")).toBeNull();
  grantAssetUrl(original);
  await screen.rerender(preview("fourth"));
  expect(screen.container.querySelector("iframe")?.src.startsWith(original)).toBe(true);
});

it("loads an edited HTML file outside the workspace from a renewed URL", async () => {
  const workspacePreview = await workspaceBrowserPreview();
  const absolutePath = "/tmp/report.html";
  const preview = (refreshRevision: number) =>
    workspacePreview({ absolutePath, title: "Report", workspaceMutationId: null, refreshRevision });
  grantAssetUrl("data:text/html,original", { fileRevision: "one" });
  await using screen = await render(preview(0));
  const opened = screen.container.querySelector("iframe");
  expect(opened?.getAttribute("src")).toMatch(/^data:text\/html,original/);
  expect(assetUrlState).toHaveBeenLastCalledWith(
    EnvironmentId.make("test"),
    { _tag: "media-file", threadId: ThreadId.make("test"), path: absolutePath },
    null,
  );

  grantAssetUrl("data:text/html,original", { fileRevision: "one", waiting: true });
  await screen.rerender(preview(1));
  expect(assetUrlState).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), "refresh:1");
  expect(screen.container.querySelector("iframe")).toBe(opened);

  grantAssetUrl("data:text/html,edited", { fileRevision: "two" });
  await screen.rerender(preview(1));
  await vi.waitFor(() => {
    const reloaded = screen.container.querySelector('iframe:not([aria-hidden="true"])');
    expect(reloaded).not.toBe(opened);
    expect(reloaded?.getAttribute("src")).toMatch(/^data:text\/html,edited/);
  });
});

it("keeps an unchanged workspace HTML page loaded across commands and renews its grant", async () => {
  const workspacePreview = await workspaceBrowserPreview();
  const preview = (mutation: string) =>
    workspacePreview({
      absolutePath: "/repo/report.html",
      title: "Report",
      workspaceMutationId: mutation,
    });
  const minted = (url: string, fileRevision: string, expiresAt: number) =>
    assetUrlState.mockReturnValue({ _tag: "Success", url, expiresAt, fileRevision });
  const latestFrameSrc = (screen: Screen) =>
    screen.container.querySelector("iframe")?.getAttribute("src");
  refresh.mockReset();
  using _timers = fakeTimers();
  vi.setSystemTime(0);
  const expiresAt = 60 * 60_000;
  minted("data:text/html,original", "one", expiresAt);
  await using screen = await render(preview("first"));
  const opened = screen.container.querySelector("iframe");
  expect(latestFrameSrc(screen)).toMatch(/^data:text\/html,original/);

  // Agent commands re-mint the URL; the page and everything it loaded are unchanged.
  minted("data:text/html,renewed", "one", expiresAt + 30 * 60_000);
  await screen.rerender(preview("second"));
  await screen.rerender(preview("third"));
  expect(screen.container.querySelector("iframe")).toBe(opened);
  expect(latestFrameSrc(screen)).toMatch(/^data:text\/html,original/);
  expect(refresh).not.toHaveBeenCalled();

  // Its grant is about to expire, so the page moves to the URL minted since.
  await act(() => vi.advanceTimersByTime(59 * 60_000));
  expect(latestFrameSrc(screen)).toMatch(/^data:text\/html,renewed/);
  expect(refresh).not.toHaveBeenCalled();

  // With no command since, the page asks for a fresh URL itself and moves to it.
  refresh.mockResolvedValue(null);
  await act(() => vi.advanceTimersByTime(30 * 60_000));
  expect(refresh).toHaveBeenCalledTimes(1);
  minted("data:text/html,renewed-again", "one", expiresAt + 90 * 60_000);
  await screen.rerender(preview("third"));
  expect(latestFrameSrc(screen)).toMatch(/^data:text\/html,renewed-again/);

  minted("data:text/html,edited", "two", expiresAt + 90 * 60_000);
  await screen.rerender(preview("fourth"));
  expect(latestFrameSrc(screen)).toMatch(/^data:text\/html,edited/);

  // The page stays while disconnected. It may have been cut, so it loads again afterwards.
  assetUrlState.mockReturnValue({ _tag: "Loading" });
  await screen.rerender(preview("fourth"));
  expect(latestFrameSrc(screen)).toMatch(/^data:text\/html,edited/);
  minted("data:text/html,reconnected", "two", expiresAt + 90 * 60_000);
  await screen.rerender(preview("fourth"));
  expect(latestFrameSrc(screen)).toMatch(/^data:text\/html,reconnected/);
});

function planningPdf(
  titles = ["Quarterly outlook", "Delivery milestones", "Budget and risks"],
  firstHeight = 140,
  pageHeight = 792,
) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${titles.length} /Kids [${titles.map((_, index) => `${3 + index * 2} 0 R`).join(" ")}] >>`,
  ];
  const font = 3 + titles.length * 2;
  for (const [index, title] of titles.entries()) {
    const text = `/GS1 gs BT /F1 24 Tf 30 ${index === 0 ? 70 : 700} Td ${index === 0 ? "(Quarter) Tj /F2 24 Tf (ly outlook) Tj" : `(${title}) Tj`} ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 ${index === 0 ? firstHeight : pageHeight}] /Rotate ${index === 2 ? 90 : 0} /Resources << /Font << /F1 ${font} 0 R /F2 ${font + 1} 0 R >> /ExtGState << /GS1 << /TR << /FunctionType 2 /Domain [0 1] /C0 [0] /C1 [1] /N 2 >> >> >> >> /Contents ${4 + index * 2} 0 R >>`,
      `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    );
  }
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");
  let source = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(source.length);
    source += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = source.length;
  source += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new Blob([source], { type: "application/pdf" });
}

// Resolves once pdf.js has parsed the next document and every page size the viewer reads.
function nextPdfLoad() {
  return new Promise<import("pdfjs-dist").PDFDocumentLoadingTask>((resolve) =>
    pdfOpens.push(resolve),
  ).then(async (task) => {
    const document = await task.promise;
    await Promise.all(
      Array.from({ length: document.numPages }, (_, index) => document.getPage(index + 1)),
    );
  });
}

it("keeps a workspace PDF's page, offset and zoom when a new revision reloads it", async () => {
  assetUrlState.mockReset();
  pdfOpens.length = 0;
  using _native = vi.spyOn(navigator, "pdfViewerEnabled", "get").mockReturnValue(false);
  using originalPdf = objectUrl(planningPdf());
  // A taller first page moves page 2, so only a page-relative restore lands on the same spot.
  using updatedPdf = objectUrl(
    planningPdf(["Quarterly outlook", "Delivery milestones", "Updated budget"], 500),
  );
  const original = originalPdf.url;
  const updated = updatedPdf.url;
  const workspacePreview = await workspaceBrowserPreview(original);
  const preview = (src: string, mutation: string, path = "/repo/planning.pdf") => {
    assetUrlState.mockReturnValue({
      _tag: "Success",
      url: `${src}#preview`,
      expiresAt: Date.now() + 3_600_000,
    });
    return (
      <div className="flex h-[600px] w-[320px]">
        {workspacePreview({
          absolutePath: path,
          title: "Planning PDF",
          workspaceMutationId: mutation,
        })}
      </div>
    );
  };
  const reload = async (screen: Screen, element: ReactElement) => {
    const loaded = nextPdfLoad();
    await screen.rerender(element);
    await loaded;
  };
  const loaded = nextPdfLoad();
  await using screen = await render(preview(original, "one"));
  await loaded;
  await expect.element(screen.getByText("1 / 3 pages", { exact: true })).toBeVisible();
  using workers = vi.spyOn(window, "Worker");
  const region = () => screen.getByRole("region", { name: "Planning PDF" }).element();
  const offset = () =>
    region().getBoundingClientRect().top -
    region().querySelector('canvas[aria-label="Page 2"]')!.getBoundingClientRect().top;
  await screen.getByRole("button", { name: "Zoom in", exact: true }).click();
  const zoom = screen.container.textContent!.match(/\d+%/)![0];
  await reload(screen, preview(original, "first-page"));
  await expect.element(screen.getByText("1 / 3 pages", { exact: true })).toBeVisible();
  expect(screen.container.textContent).toContain(zoom);

  await screen.getByRole("button", { name: "Next page", exact: true }).click();
  await expect.element(screen.getByText("2 / 3 pages", { exact: true })).toBeVisible();
  const top = region().scrollTop + 100;
  await act(async () => {
    const scrolled = new Promise((resolve) =>
      region().addEventListener("scroll", resolve, { once: true }),
    );
    region().scrollTo({ top, left: 80 });
    await scrolled;
  });
  const savedOffset = offset();

  await reload(screen, preview(updated, "two"));
  await expect.element(screen.getByText("2 / 3 pages", { exact: true })).toBeVisible();
  expect(screen.container.textContent).toContain(zoom);
  expect(region().scrollLeft).toBe(80);
  expect(offset()).toBeCloseTo(savedOffset, 0);
  expect(workers).not.toHaveBeenCalled();

  await reload(screen, preview(updated, "two", "/repo/another.pdf"));
  await expect.element(screen.getByText("1 / 3 pages", { exact: true })).toBeVisible();
  expect(screen.container.textContent).toContain("Fit width");
  expect(region().scrollTop).toBe(0);
  expect(region().scrollLeft).toBe(0);
  expect(workers).not.toHaveBeenCalled();
});

function officeWorkerReply(
  worker: Worker,
  request: OfficeWorkerRequest,
  transfer: Transferable[] = [],
) {
  const response = new Promise<OfficeWorkerResult>((resolve) =>
    worker.addEventListener(
      "message",
      (event: MessageEvent<OfficeWorkerResult>) => resolve(event.data),
      { once: true },
    ),
  );
  worker.postMessage(request, transfer);
  return response;
}

const SINGLE_CHAPTER_EPUB = {
  "META-INF/container.xml":
    '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
  "book.opf":
    '<package><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>',
};

function zipOf(files: Record<string, string | ArrayBuffer | Uint8Array>) {
  const archive = new JSZip();
  for (const [path, content] of Object.entries(files)) archive.file(path, content);
  return archive;
}

// Rewrites the pixel size a PNG declares in its IHDR chunk, or a JPEG in its baseline frame header.
function setImageSize(image: ArrayBuffer, format: "jpeg" | "png", width: number, height: number) {
  const view = new DataView(image);
  if (format === "png") {
    view.setUint32(16, width);
    view.setUint32(20, height);
    return;
  }
  let i = 2;
  while (view.getUint8(i + 1) !== 0xc0) i += 2 + view.getUint16(i + 2);
  view.setUint32(i + 5, (height << 16) | width);
}

const CAPTIONED_IMAGE_ARCHIVES = {
  epub: {
    ...SINGLE_CHAPTER_EPUB,
    "chapter.xhtml": '<html><body><p>retained caption</p><img src="cover.png"/></body></html>',
  },
  odt: {
    "content.xml":
      '<office:document><office:text><text:p>retained caption</text:p><draw:image xlink:href="cover.png"/></office:text></office:document>',
  },
};

const IMAGE_CAPTION_TABLE = "<table><tr><td>retained caption</td></tr></table>";

// Saved notebook HTML that embeds the image as a data URL, in the spelling each kind is named for.
const CAPTIONED_IMAGE_HTML = {
  html: (base64: string) => `${IMAGE_CAPTION_TABLE}<img src="data:image/png;base64,${base64}">`,
  "encoded-html": (base64: string) =>
    `${IMAGE_CAPTION_TABLE}<img src="&#100ata:image/png;base64,${base64}">`,
  "wrapped-jpeg-html": (base64: string) =>
    `${IMAGE_CAPTION_TABLE}<img src="data:image/jpeg;base64,${base64}">`,
  "wrapped-jpg-html": (base64: string) =>
    `${IMAGE_CAPTION_TABLE}<img src="data:image/jpg;base64,${base64}">`,
  unquoted: (base64: string) =>
    `${IMAGE_CAPTION_TABLE}<p>"data:image/png;base64,${base64} chart</p><img src=data:image/png;base64,${base64} width=300 srcset="data:image/png;base64,${base64} 1.5x">`,
};

type ImageNotebookKind = "ipynb" | keyof typeof CAPTIONED_IMAGE_HTML;

// A notebook whose one code cell saved the image, as an image output or inside HTML output.
function captionedImageNotebook(kind: ImageNotebookKind, image: ArrayBuffer) {
  const bytes = new Uint8Array(image, 0, kind === "unquoted" ? 24 : undefined);
  let base64 = btoa(String.fromCharCode(...bytes));
  if (kind.startsWith("wrapped-jp")) base64 = `${base64.replace(/.{76}/g, "$&\n")}\n`;
  const data =
    kind === "ipynb"
      ? { "image/png": base64 }
      : { "text/html": CAPTIONED_IMAGE_HTML[kind](base64) };
  const output = { data: { ...data, "text/plain": "retained caption" } };
  const notebook = {
    nbformat: 4,
    cells: [{ cell_type: "code", source: "plot()", outputs: [output] }],
  };
  return utf8(JSON.stringify(notebook)).buffer;
}

// The request that opens a `kind` document whose one captioned image is `image`.
async function captionedImageRequest(
  kind: keyof typeof CAPTIONED_IMAGE_ARCHIVES | ImageNotebookKind,
  image: ArrayBuffer,
): Promise<Extract<OfficeWorkerRequest, { type: "open" }>> {
  if (kind === "epub" || kind === "odt") {
    const archive = zipOf({ "cover.png": image, ...CAPTIONED_IMAGE_ARCHIVES[kind] });
    return { type: "open", kind, bytes: await archive.generateAsync({ type: "arraybuffer" }) };
  }
  return { type: "open", kind: "ipynb", bytes: captionedImageNotebook(kind, image) };
}

function expectNotebookImageOutput(
  output: NotebookCell["outputs"][number],
  expectedKind: "html" | "image" | "text",
) {
  expect(output.kind).toBe(expectedKind);
  if (output.kind === "html") {
    const rendered = new DOMParser().parseFromString(
      sanitizeDocumentHtml(output.text),
      "text/html",
    );
    expect(rendered.images).toHaveLength(1);
    expect(rendered.querySelector("td")!.textContent).toBe("retained caption");
  }
  if (expectedKind === "text") expect(output.text).toBe("retained caption");
}

// The markup of the first page of an opened EPUB or page-based document.
async function firstPageHtml(worker: Worker, result: OfficeWorkerResult) {
  if (result.type === "epub") {
    const page = await officeWorkerReply(worker, { type: "epub-page", index: result.first });
    if (page.type !== "epub-page" || !("html" in page.result))
      throw new Error("Expected EPUB chapter");
    return page.result.html;
  }
  if (result.type !== "document") throw new Error("Expected document");
  return result.pages[0]!.html;
}

it.each([
  "epub",
  "odt",
  "ipynb",
  "html",
  "encoded-html",
  "wrapped-jpeg-html",
  "wrapped-jpg-html",
  "unquoted",
] as const)("bounds %s image pixels before returning browser markup", async (kind) => {
  const format = kind.startsWith("wrapped-jp") ? "jpeg" : "png";
  const canvas = new OffscreenCanvas(2, 3);
  canvas.getContext("2d");
  const blob = await canvas.convertToBlob({ type: `image/${format}` });
  // The worker keeps the 2 x 3 image and drops the 12000 x 12000 one, leaving its caption.
  for (const [width, height, kept] of [
    [2, 3, true],
    [12000, 12000, false],
  ] as const) {
    const image = await blob.arrayBuffer();
    setImageSize(image, format, width, height);
    const request = await captionedImageRequest(kind, image);
    using worker = officeWorker();
    const result = await officeWorkerReply(worker, request, [request.bytes]);
    if (result.type === "notebook") {
      const keptKind = kind === "ipynb" ? "image" : "html";
      expectNotebookImageOutput(result.cells[0]!.outputs[0]!, kept ? keptKind : "text");
    } else {
      const html = await firstPageHtml(worker, result);
      expect(html.includes("<img")).toBe(kept);
      expect(html).toContain("retained caption");
    }
  }
});
