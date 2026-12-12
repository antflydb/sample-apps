# Antfly sample apps

Small, complete apps built on [Antfly](https://github.com/antflydb/antfly).
Each one runs on its own; copy the directory and change what you need.

| App | What it shows |
| --- | --- |
| [simple-file-search](simple-file-search) | Search photos, recordings, and PDFs in S3 buckets and Google Drive folders with words, an image, or both. Go and React, with EmbeddingGemma 2 for images and text and Whisper for audio. |
| [Standup Rolodex](rolodex) | Listen to a standup and show a card for each company or contact named. Whisper, GLiNER and the Antfly database all run in the browser tab with WebGPU and WASM, and every name in the rolodex biases what Whisper hears. |
| [censor-kitten](censor-kitten) | Run local Antfly decision inference in Chromium with WebGPU. Cover distressing text with clickable spoilers using a customizable prompt. |

## License

MIT. See [LICENSE](LICENSE).
