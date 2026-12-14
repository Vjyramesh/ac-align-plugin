export const MAX_FILE_BYTES = 10 * 1024 * 1024;

export function validateMeetingFile(file) {
  if (!file || !/\.(pdf|docx)$/i.test(file.name)) {
    throw new Error('Choose a PDF (.pdf) or Word (.docx) file.');
  }
  if (!file.size) throw new Error('The selected file is empty. Choose a file containing meeting notes.');
  if (file.size > MAX_FILE_BYTES) throw new Error('The selected file exceeds 10 MiB. Choose a smaller file.');
}

export async function readMeetingFile(file, signal) {
  validateMeetingFile(file);
  signal?.throwIfAborted();
  let buffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    throw new Error('Could not read the selected file. Select it again and retry.');
  }
  signal?.throwIfAborted();
  const bytes = new Uint8Array(buffer);
  if (/\.pdf$/i.test(file.name)) {
    if (new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-') {
      throw new Error('This file is not a valid PDF. Export the original document as PDF and retry.');
    }
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    return { inlineData: { mimeType: 'application/pdf', data: btoa(binary) } };
  }
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 3 || bytes[3] !== 4) {
    throw new Error('This file is not a readable DOCX. Save it as an unencrypted .docx file and retry.');
  }
  if (!window.mammoth?.extractRawText) {
    throw new Error('The Word reader could not load. Check access to cdn.jsdelivr.net and reload the plugin.');
  }
  let result;
  try {
    result = await window.mammoth.extractRawText({ arrayBuffer: buffer });
  } catch {
    throw new Error('Could not read the Word document. It may be damaged or encrypted. Try exporting it as PDF.');
  }
  signal?.throwIfAborted();
  const text = result.value.trim();
  if (!text) {
    throw new Error('The Word document contains no readable text. Export image-only notes as PDF instead.');
  }
  if (text.length > 60000) {
    throw new Error('The Word document exceeds 60,000 text characters. Split it into smaller documents.');
  }
  return { text };
}
