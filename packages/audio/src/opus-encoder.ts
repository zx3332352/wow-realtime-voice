import OpusScript from "opusscript";

/** PCM16 → Opus。一路音频一个实例，用完 destroy。 */
export class OpusEncoder {
  private readonly encoder: OpusScript;

  constructor(sampleRate: 8000 | 12000 | 16000 | 24000 | 48000, channels = 1) {
    this.encoder = new OpusScript(sampleRate, channels, OpusScript.Application.VOIP);
  }

  encode(pcm: Int16Array): Uint8Array {
    if (pcm.length === 0) return new Uint8Array(0);
    const encoded = this.encoder.encode(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), pcm.length);
    return new Uint8Array(encoded);
  }

  destroy(): void {
    this.encoder.delete();
  }
}
