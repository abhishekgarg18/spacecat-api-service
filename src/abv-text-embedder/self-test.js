/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

// @ts-check

/**
 * Reference for the embedder self-test: one fixed sentence and the vector the ABV MCP
 * connector produced for it (aem-content-connectivity-services,
 * `mcpservers/adobe-brand-visibility/test/golden/vectors.queries.json`, model
 * Xenova/all-MiniLM-L6-v2@q8, onnxruntime-web WASM). With the pinned model and runtime the
 * embedder reproduces it bit for bit; a lower similarity means the runtime or a library now
 * computes
 * different numbers (design doc, section 3.3).
 */

export const SELF_TEST_TEXT = "Do we show up in Google's AI Overviews?";

/** Little-endian float32, base64. */
export const SELF_TEST_VECTOR_B64 = 'LgipvVpsuL3fPZw8w5K4O4uDxj2zuZo8APC2vF49y7yr/DG9R0N8vCH8f72QomY9WeMRPWkhLrwfDwq8w9xVvQCY6zxB/he9hnW+vPRvk70bI0+8OhRLPR4QmD1DVVW9L+8bvZiYQbzts8M8XjdqvTtRgDz9OJ07qm3DvDgYyjtpX/g9kJk2PR5SPb29ACi92I8KvTwsCT1eHoY9owYPPKlnODvJgYG9HXZlvWVCIb3siKI9vzUBPdMwW71MDK+9O166PN/eHT1gB8a9YkA2vXdhcj3Zzki9kfFtvHq0vDw/2O68SSe3vIagkjzLdIQ9Y4jTvP4Ca72b3II94NiBPcjPWD0sPuY8hCGAPWX41LwkA9Y7V0jevbVQfD163LA9MMgsvZ3wLb2qAXW8SOegPJ6tQrx395a8AL03PefvWb1s4ri89ZFovUYysD0g02E9m+C+vB3Jb7yfOZe80xz0u2LMOjy16oW8D1qUO/1H9b0xIQY7FdiHOpfjGj1LwXo8pw7BvG8Lpb179AS81dMuPEONOr34KbS8UjmLPHhQKL2P6mC9XvRxPb/cYD3RjJM7bjiDPY0lj7x4WUk8Ze6aPVNPrT1uJk+972j4PLopRr358V49bnqWPOZL3D1hLOO7EWCcPDKTxbxcgZ49SYdsPe/xPDz9ARQ9p0b0vbFgA4rh4dM7+s6FvSM0Wz22mpe8n2oAvWGj2bz1Uqu8KvJAvcWEXrzJBnm9tTFiu2ibJj4ifz68GUenPR3ajjzADI08N3cCPfnkjT0Rr069xuGNvX4LGz1FUsa8oI8EPffvPr2EKiA9PKSpPUutrLtGNn29J3zOOz/zjLuXZay9zbvYPAES9b2BYj28JuBAvM/8oD3Aacu96uwdPeJ1UzxOQdQ8Ptonu+JrejzieYy8pDdivfUjtL0NiPs78T+XPO+Ca70nqZg93nPsutKf6ru1t8o8GNdjvd6yy71JrGY9IbBTPczvAL0+Yjg8K7/Ouz4n3buqewK8YHgCPfp3G71cp0491qkova4W1j1klCu8VUyUPdfWhD0pPXE9Q9DGvAuTzDxBY7q8cDcdPTLDf7ySE4c7qF+EvJR5vb0AQBK8DAQgvNJFJT2953i9jYgUPfAxxLyV7MU8sUOLvXgMrjyxPPY7RQCLvBVvUL2bXsW9dcOVPIBGu7yld449MnzhvU3d7gj5Caq9ROUuvWYzUL2PXYa9mpo6vZShl7zqzok9M/wZPQemP7yV44o9k2iuu8CupDvyPAu9PneRPB+LtjxGhD69jnW+OWraLL3Ndr68umyVOxmhpr0YYMC8y4nlvIiVPL1v/TA9FzC0PBsWST16naM9NEmcvC41Vr3kfzU9TjIdvY51271SV/U8OQnbPOUZgzss/ig9h72svaww1zy9kWg9J1j7uf3lir1fmNi8ofXBvDl6hr2JpBI9kHz8u/8Pfz3luU+9Hv9Rvd+cZDwASSk98B/YvLfeob1tLIK9iKELPfYRDz1dvsI8eGzBu9yblDsCL1O9QUtDPGqlY704Uea7wUhNvc3QurxwaQQ99MO0PIoJz7zL6p+9+4e/PFM66r0TUim9OwWovOd13rwTD5s9FOSTPVDDD71XGKY81/QXvuSegz253SG950uIPZKqB70tZ809GqUFPVFiSL2ypwg9KT5MPBjjGj2MDxm91HGlvEd/Fr3mJQ49RlTjvQbLpLLpCuS7OxIEPp6v8j1aQHk8nU5IPftMiTznPyK9q7IrPadzpL1hBhO8E+NhvJTuf707eke96dfSO/9U/j0U19g84meOPMxlY7z6P1E8VWkqvEp5zDvMa/M8mJUcvcKK6jv8lx88Z8f6OkW4b70llFw8SHWovddXYz0Mwba8pzjLPYlTCruyWZy8gKUfPlIBiLr6IU68jK6LvO3F/bxT6mc8x4IBvQ8D6zx0l409svWeOrAVvz0E66A9UVfOvG59Tr1QBJk9O7Unu3pfhb0cZjK9JaM9PejTlz39b/o9z04tPNmh+zs5iOq9cJWkuusdcTyPSKI9qIMRPdDVVDzmaJI8';
