import { useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { MAX_FILES, SUPPORTED_FILES } from "../../shared/files.ts";
import { MAX_IMAGES } from "../../shared/protocol.ts";
import { filePaths, isAttachable, isImage, pastedFiles, prepareFile, prepareImage, withPaths } from "../lib/attach.ts";
import { reasonText } from "../lib/format.ts";
import { EMPTY_DRAFT } from "../model/handoff.ts";
import type { ChatScreen } from "./useChatScreen.ts";

type DropHandlers = { onPaste: (event: ClipboardEvent) => void; onDragOver: (event: DragEvent) => void; onDrop: (event: DragEvent) => void };

// 貼り付けとドロップで、画像とファイルを添える。添えられない物は、パスが分かれば入力欄に入れる。
export function useAttaching({ mounted, composer, giveBack, showProblem }: ChatScreen): { preparing: boolean; dropHandlers: DropHandlers } {
  // 読み込みの途中の組の数。0 になるまで送らせない。
  const [preparing, setPreparing] = useState(0);
  const attaching = useRef<Promise<void>>(Promise.resolve());

  const insertPaths = (paths: string[]) => {
    if (paths.length === 0) return;
    if (!mounted.current) return giveBack({ ...EMPTY_DRAFT, text: paths.join("\n") });
    composer.current.setText(withPaths(composer.current.read().text, paths));
  };

  // 戻り値は、添えられなかった理由と、その名前。
  const attachAll = async (files: File[]) => {
    const failures: { name: string; reason: string }[] = [];
    const full = new Set<string>();
    for (const file of files) {
      const picture = isImage(file);
      const draft = composer.current.read();
      if (picture ? draft.images.length >= MAX_IMAGES : draft.files.length >= MAX_FILES) {
        const reason = picture ? `画像は1通に${MAX_IMAGES}枚までです。超えた分は添えていません` : `ファイルは1通に${MAX_FILES}件までです。超えた分は添えていません`;
        if (!full.has(reason)) failures.push({ name: file.name, reason });
        full.add(reason);
        continue;
      }
      try {
        if (picture) {
          const image = await prepareImage(file);
          if (mounted.current) composer.current.attach(image);
          else giveBack({ ...EMPTY_DRAFT, images: [image] });
        } else {
          const prepared = await prepareFile(file);
          if (mounted.current) composer.current.attachFile(prepared);
          else giveBack({ ...EMPTY_DRAFT, files: [prepared] });
        }
      } catch (reason) {
        failures.push({ name: file.name, reason: reasonText(reason) });
      }
    }
    return failures;
  };

  const addFiles = (files: File[], paths: string[] = []) => {
    const attachable = files.filter(isAttachable);
    const unsupported = files.filter((file) => !isAttachable(file));
    const nameOf = (path: string) => path.split("/").filter(Boolean).at(-1) ?? "";
    // macOS のパスの名前は、File の名前と Unicode の合成の形が違うことがある。
    const same = (path: string, name: string) => nameOf(path).normalize() === name.normalize();
    insertPaths(paths.filter((path) => !attachable.some((file) => same(path, file.name))));
    const named = (list: File[]) => list.map((file) => `「${file.name}」`).join("");
    const refused =
      unsupported.length === 0
        ? []
        : paths.length > 0
          ? [`${named(unsupported)}は添えられないので、パスを入力欄に入れました。${SUPPORTED_FILES}`]
          : [`${named(unsupported)}は添えられません。${SUPPORTED_FILES}。場所を伝えるには、Finder で選んで option+command+C を押してパスをコピーし、ここに貼り付けてください`];
    if (files.length > 0) showProblem(refused.length > 0 ? refused.join("。") : undefined);
    if (attachable.length === 0) return;
    setPreparing((count) => count + 1);
    // 件数を数え間違えないよう、順に読み込む。
    attaching.current = attaching.current.then(async () => {
      const failures = await attachAll(attachable);
      insertPaths(paths.filter((path) => failures.some(({ name }) => same(path, name))));
      if (failures.length > 0) showProblem([...refused, ...failures.map(({ reason }) => reason)].join("。"));
      setPreparing((count) => count - 1);
    });
  };

  const onPaste = (event: ClipboardEvent) => {
    if (!(event.target instanceof HTMLTextAreaElement)) return;
    const files = pastedFiles([...event.clipboardData.files], event.clipboardData.getData("text/plain"));
    if (!files) return;
    event.preventDefault();
    addFiles(files);
  };
  // ファイルを受けないと、ブラウザはそのファイルを開いて画面を離れる。
  const onDragOver = (event: DragEvent) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };
  const onDrop = (event: DragEvent) => {
    const paths = filePaths(event.dataTransfer.getData("text/uri-list"));
    if (paths.length === 0 && !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    addFiles([...event.dataTransfer.files], paths);
  };
  return { preparing: preparing > 0, dropHandlers: { onPaste, onDragOver, onDrop } };
}
