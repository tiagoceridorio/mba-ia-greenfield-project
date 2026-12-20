import {
  FALLBACK_DOWNLOAD_FILENAME,
  attachmentDisposition,
} from './content-disposition.util';

describe('attachmentDisposition', () => {
  it('should keep a plain ASCII name in both parameters', () => {
    expect(attachmentDisposition('aula.mp4')).toBe(
      `attachment; filename="aula.mp4"; filename*=UTF-8''aula.mp4`,
    );
  });

  it('should replace accents in the ASCII fallback and percent-encode them in filename*', () => {
    expect(attachmentDisposition('Aula de introdução.mp4')).toBe(
      `attachment; filename="Aula de introdu__o.mp4"; filename*=UTF-8''Aula%20de%20introdu%C3%A7%C3%A3o.mp4`,
    );
  });

  it('should drop quotes and backslashes from the ASCII fallback', () => {
    const value = attachmentDisposition('my "best" \\ clip.mp4');

    expect(value).toContain('filename="my best  clip.mp4"');
    expect(value).toContain(
      `filename*=UTF-8''my%20%22best%22%20%5C%20clip.mp4`,
    );
  });

  it('should remove CR/LF so the value cannot inject headers', () => {
    const value = attachmentDisposition('clip\r\nX-Injected: 1.mp4');

    expect(value).not.toMatch(/[\r\n]/);
    expect(value).toContain('filename="clipX-Injected: 1.mp4"');
  });

  it("should percent-encode the RFC 5987 reserved characters '()*", () => {
    expect(attachmentDisposition("it's (final)*.mp4")).toContain(
      `filename*=UTF-8''it%27s%20%28final%29%2A.mp4`,
    );
  });

  it('should fall back to a default name when nothing printable is left', () => {
    expect(attachmentDisposition('"\r\n"')).toBe(
      `attachment; filename="${FALLBACK_DOWNLOAD_FILENAME}"; filename*=UTF-8''%22%22`,
    );
    expect(attachmentDisposition('\r\n')).toBe(
      `attachment; filename="${FALLBACK_DOWNLOAD_FILENAME}"; filename*=UTF-8''${FALLBACK_DOWNLOAD_FILENAME}`,
    );
  });
});
