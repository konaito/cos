import { useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { MAX_IMAGES } from "../../shared/protocol.ts";
import { filePaths, pastedFiles, prepareImage, withPaths } from "../lib/attach.ts";
import { reasonText } from "../lib/format.ts";
import type { ChatScreen } from "./useChatScreen.ts";

type DropHandlers = { onPaste: (event: ClipboardEvent) => void; onDragOver: (event: DragEvent) => void; onDrop: (event: DragEvent) => void };

// 貼り付けとドロップで、画像を添えるか、ファイルのパスを入力欄に入れる。
export function useAttaching({ mounted, composer, giveBack, showProblem }: ChatScreen): { preparing: boolean; dropHandlers: DropHandlers } {
  // 読み込みの途中の画像の数。0 になるまで送らせない。
  const [preparing, setPreparing] = useState(0);
  const attaching = useRef<Promise<void>>(Promise.resolve());

  const attachAll = async (files: File[]) => {
    const failures: string[] = [];
    for (const file of files) {
      if (composer.current.read().images.length >= MAX_IMAGES) {
        failures.push(`画像は1通に${MAX_IMAGES}枚までです。超えた分は添えていません`);
        break;
      }
      try {
        const image = await prepareImage(file);
        if (mounted.current) composer.current.attach(image);
        else giveBack({ text: "", images: [image] });
      } catch (reason) {
        failures.push(reasonText(reason));
      }
    }
    if (failures.length > 0) showProblem(failures.join("。"));
    setPreparing((count) => count - 1);
  };
  const addFiles = (files: File[]) => {
    if (files.length === 0) return;
    showProblem(undefined);
    setPreparing((count) => count + 1);
    // 枚数を数え間違えないよう、順に読み込む。
    attaching.current = attaching.current.then(() => attachAll(files));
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
    const files = [...event.dataTransfer.files];
    const images = files.filter((file) => file.type.startsWith("image/"));
    const others = files.filter((file) => !file.type.startsWith("image/"));
    const pictured = new Set(images.map((file) => file.name));
    const wanted = paths.filter((path) => !pictured.has(path.split("/").filter(Boolean).at(-1) ?? ""));
    addFiles(images);
    if (wanted.length > 0) {
      const { text, images: kept } = composer.current.read();
      composer.current.write({ text: withPaths(text, wanted), images: kept });
    } else if (others.length > 0) {
      showProblem(`${others.map((file) => `「${file.name}」`).join("")}のパスは入れられません。ブラウザからは、ドロップしたファイルの場所を取得できません。Finder で選んで option+command+C を押すとパスをコピーできるので、ここに貼り付けてください`);
    }
  };
  return { preparing: preparing > 0, dropHandlers: { onPaste, onDragOver, onDrop } };
}
