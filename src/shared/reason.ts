const SENTENCE = /(です|ます|ません|ました|でした|ください)(（.*）)?。?$/;

export function withReason(failure: string, reason: string): string {
  return SENTENCE.test(reason) ? `${failure}。${reason.replace(/。$/, "")}。` : `${failure}（${reason}）`;
}
