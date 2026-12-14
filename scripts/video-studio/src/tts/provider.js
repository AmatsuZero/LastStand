/**
 * @typedef {Object} TtsResult
 * @property {string} outputPath Absolute path to the verified WAV file.
 * @property {number} durationMs Duration measured from the encoded WAV data.
 * @property {number} sampleRateHz PCM sample rate.
 * @property {number} channels Number of encoded audio channels.
 * @property {string} sha256 SHA-256 digest of the encoded WAV file.
 *
 * @typedef {Object} TtsProvider
 * @property {(request: {text: string, outputPath: string, voice?: {speakerId?: number, speed?: number}}) => Promise<TtsResult>} synthesize
 */

/**
 * Wrap a synthesis function in the stable provider interface used by the studio.
 * The function stays dependency-injected so local and future providers can share
 * the same episode pipeline without sharing their runtime implementation.
 *
 * @param {TtsProvider['synthesize']} synthesize
 * @returns {TtsProvider}
 */
export function createTtsProvider(synthesize) {
  if (typeof synthesize !== 'function') {
    throw new TypeError('TTS provider requires a synthesize function.');
  }

  return Object.freeze({ synthesize });
}
