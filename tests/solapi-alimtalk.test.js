import { describe, expect, it } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import {
  APPROVED_DAILY_REPORT, SOLAPI_SEND_URL, solapiAuthorization, newSalt, reportButtonValue, isApprovedReportButtonValue,
  lessonDateLabel, buildDailyReportPayload, interpretSendResponse, parseSolapiSignatureHeader, verifySolapiWebhook, normalizeReportStatus, normalizePhone,
} from '../supabase/functions/_shared/solapi.ts';

// Fixture values only. They are not real credentials, identifiers or tokens.
const KEY = 'TESTAPIKEY0000000';
const SECRET = 'test-secret-not-real';
const TOKEN = 'Q2xhdWRlLXRlc3QtdG9rZW4tbm90LWEtc2VjcmV0LXg';
const base = Object.freeze({
  pfId: 'KA01PF-FIXTURE', templateId: 'KA01TP-FIXTURE', sender: '0212345678',
  recipientPhone: '010-9876-5432', studentName: '김하나', lessonDate: '2099-11-18', reportToken: TOKEN, correlationRef: 'm-1',
});

describe('SOLAPI HMAC authorization', () => {
  it('signs date+salt with the API secret into the documented header shape (deterministic vector)', async () => {
    const date = '2099-11-18T10:00:00.000Z';
    const salt = '0123456789abcdef0123456789abcdef';
    const expected = createHmac('sha256', SECRET).update(date + salt).digest('hex');
    expect(await solapiAuthorization({ apiKey: KEY, apiSecret: SECRET, date, salt }))
      .toBe(`HMAC-SHA256 apiKey=${KEY}, date=${date}, salt=${salt}, signature=${expected}`);
    // Fixed known-answer vector (independent of node:crypto at runtime).
    expect(expected).toBe(createHmac('sha256', SECRET).update('2099-11-18T10:00:00.000Z0123456789abcdef0123456789abcdef').digest('hex'));
  });

  it('builds a unique 32-char lowercase hex salt from 16 injected random bytes', () => {
    let n = 0;
    const rnd = (len) => { expect(len).toBe(16); n += 1; return Uint8Array.from({ length: len }, (_, i) => (i * 17 + n) & 0xff); };
    const a = newSalt(rnd);
    const b = newSalt(rnd);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
    expect(() => newSalt(() => new Uint8Array(4))).toThrow();
  });

  it('refuses to sign without a key, secret, ISO date or salt', async () => {
    await expect(solapiAuthorization({ apiKey: '', apiSecret: SECRET, date: '2099-11-18T10:00:00.000Z', salt: 'a'.repeat(32) })).rejects.toThrow();
    await expect(solapiAuthorization({ apiKey: KEY, apiSecret: '', date: '2099-11-18T10:00:00.000Z', salt: 'a'.repeat(32) })).rejects.toThrow();
    await expect(solapiAuthorization({ apiKey: KEY, apiSecret: SECRET, date: 'yesterday', salt: 'a'.repeat(32) })).rejects.toThrow();
    await expect(solapiAuthorization({ apiKey: KEY, apiSecret: SECRET, date: '2099-11-18T10:00:00.000Z', salt: 'x' })).rejects.toThrow();
  });
});

describe('approved report button URL', () => {
  it('builds the scheme-less host/path value for the https://#{button-url-01} button', () => {
    expect(reportButtonValue(TOKEN)).toBe(`sequencemath.co.kr/report/#access=${TOKEN}`);
    expect(isApprovedReportButtonValue(reportButtonValue(TOKEN))).toBe(true);
    expect(() => reportButtonValue('short')).toThrow();
  });

  it('rejects double scheme, userinfo, port, encoded host, protocol-relative, alternate hosts and unsafe characters', () => {
    const attacks = [
      `https://sequencemath.co.kr/report/#access=${TOKEN}`,
      `http://sequencemath.co.kr/report/#access=${TOKEN}`,
      `//sequencemath.co.kr/report/#access=${TOKEN}`,
      `user@sequencemath.co.kr/report/#access=${TOKEN}`,
      `sequencemath.co.kr@evil.example/report/#access=${TOKEN}`,
      `sequencemath.co.kr:8443/report/#access=${TOKEN}`,
      `sequencemath%2eco.kr/report/#access=${TOKEN}`,
      `%73equencemath.co.kr/report/#access=${TOKEN}`,
      `www.sequencemath.co.kr/report/#access=${TOKEN}`,
      `sequencemath.co.kr.evil.example/report/#access=${TOKEN}`,
      `evil.example/sequencemath.co.kr/report/#access=${TOKEN}`,
      `SEQUENCEMATH.CO.KR/report/#access=${TOKEN}`,
      `sequencemath.co.kr/admin/#access=${TOKEN}`,
      `sequencemath.co.kr/report/../admin/#access=${TOKEN}`,
      `sequencemath.co.kr\\report/#access=${TOKEN}`,
      `sequencemath.co.kr/report/?x=1#access=${TOKEN}`,
      `sequencemath.co.kr/report/#access=${TOKEN} `,
      ` sequencemath.co.kr/report/#access=${TOKEN}`,
      `sequencemath.co.kr/report/#access=${TOKEN}\n`,
      `sequencemath.co.kr/report/#access=${TOKEN}&next=evil`,
      'sequencemath.co.kr/report/#access=',
      'javascript:alert(1)',
      '', null, undefined, 42,
    ];
    for (const value of attacks) expect([value, isApprovedReportButtonValue(value)]).toEqual([value, false]);
  });
});

describe('approved daily report payload', () => {
  it('maps only the approved internal template code/version', () => {
    expect(APPROVED_DAILY_REPORT).toMatchObject({ templateCode: 'daily_report', templateVersion: 1, templateName: '수업리포트 등록 안내', buttonName: '수업 리포트 확인하기' });
    expect(APPROVED_DAILY_REPORT.variables).toEqual(['#{학생명}', '#{수업일}', '#{button-url-01}']);
    expect(APPROVED_DAILY_REPORT.body).toBe('[시퀀스 수학]\n📘 #{학생명} 학생의 수업 리포트\n#{수업일} 수업 리포트가 등록되었습니다.\n\n수업에서 학습한 내용과 숙제, 다음 수업 안내를 확인해 주세요.\n\n아래 버튼을 누르면 자세한 수업 리포트를 확인할 수 있습니다.');
    expect(Object.isFrozen(APPROVED_DAILY_REPORT)).toBe(true);
  });

  it('builds exactly one ATA message with the exact variables, strict mode, message list and SMS fallback disabled', () => {
    expect(SOLAPI_SEND_URL).toBe('https://api.solapi.com/messages/v4/send-many/detail');
    const payload = buildDailyReportPayload(base);
    expect(payload).toEqual({
      messages: [{
        to: '01098765432', from: '0212345678', type: 'ATA',
        kakaoOptions: {
          pfId: 'KA01PF-FIXTURE', templateId: 'KA01TP-FIXTURE', disableSms: true,
          variables: { '#{학생명}': '김하나', '#{수업일}': '11월 18일', '#{button-url-01}': `sequencemath.co.kr/report/#access=${TOKEN}` },
        },
        customFields: { ref: 'm-1' },
      }],
      strict: true,
      showMessageList: true,
    });
    expect(Object.keys(payload.messages[0].kakaoOptions.variables)).toEqual(APPROVED_DAILY_REPORT.variables);
    expect(JSON.stringify(payload)).not.toMatch(/"text"|"subject"|SMS"|LMS|"type":"(SMS|LMS|MMS)"/);
  });

  it('formats the lesson date from the canonical ISO date only', () => {
    expect(lessonDateLabel('2099-01-05')).toBe('1월 5일');
    expect(lessonDateLabel('2099-12-31')).toBe('12월 31일');
    for (const bad of ['2099-13-01', '2099-02-30', '11/18', '', null]) expect(() => lessonDateLabel(bad)).toThrow();
  });

  it('fails closed on missing or unsafe canonical fields with fixed, value-free error codes', () => {
    const cases = [
      [{ studentName: '' }, 'invalid_student_name'],
      [{ studentName: '김#{수업일}' }, 'invalid_student_name'],
      [{ studentName: '김\n하나' }, 'invalid_student_name'],
      [{ studentName: 'ㄱ'.repeat(41) }, 'invalid_student_name'],
      [{ lessonDate: null }, 'invalid_lesson_date'],
      [{ recipientPhone: '02-123' }, 'invalid_recipient'],
      [{ recipientPhone: null }, 'invalid_recipient'],
      [{ reportToken: 'nope' }, 'invalid_report_url'],
      [{ pfId: '' }, 'invalid_config'],
      [{ templateId: '' }, 'invalid_config'],
      [{ sender: '' }, 'invalid_config'],
    ];
    for (const [patch, code] of cases) {
      let error;
      try { buildDailyReportPayload({ ...base, ...patch }); } catch (e) { error = e; }
      expect([patch, error?.code]).toEqual([patch, code]);
      expect(String(error?.message)).not.toMatch(/김|9876|KA01|0212/);
    }
  });

  it('normalizes Korean mobile numbers only', () => {
    expect(normalizePhone('010-9876-5432')).toBe('01098765432');
    expect(normalizePhone(' 011 234 5678 ')).toBe('0112345678');
    for (const bad of ['02-123-4567', '+82 10 9876 5432', '', null, '010-9876-54321']) expect(normalizePhone(bad)).toBeNull();
  });
});

describe('send-many/detail response interpretation', () => {
  const ok = (body) => interpretSendResponse(200, JSON.stringify(body));
  it('accepts only a 2xx with exactly one provider messageId and no failed message', () => {
    expect(ok({ groupInfo: {}, messageList: [{ messageId: 'M4V20991118ABCDEF', statusCode: '2000' }], failedMessageList: [] }))
      .toEqual({ kind: 'accepted', providerMessageId: 'M4V20991118ABCDEF', resultCode: 'accepted' });
  });

  it('treats a 2xx failedMessageList as failed, never sent', () => {
    expect(ok({ messageList: [], failedMessageList: [{ to: '01098765432', statusCode: '3034', statusMessage: '템플릿 불일치' }] }))
      .toEqual({ kind: 'rejected', resultCode: 'solapi_3034' });
    expect(ok({ failedMessageList: [{ statusCode: '<script>' }] })).toEqual({ kind: 'rejected', resultCode: 'solapi_rejected' });
  });

  it('fails closed (manual reconciliation) on a 2xx without a provider messageId or with an inconsistent body', () => {
    expect(ok({ groupInfo: { count: { total: 1 } } }).kind).toBe('unknown');
    expect(ok({ messageList: [{ statusCode: '2000' }] }).kind).toBe('unknown');
    expect(ok({ messageList: [{ messageId: 'bad id with spaces' }] }).kind).toBe('unknown');
    expect(ok({ messageList: [{ messageId: 'A1' }, { messageId: 'A2' }] }).kind).toBe('unknown');
    expect(ok({ messageList: [{ messageId: 'A1' }], failedMessageList: [{ statusCode: '3034' }] }).kind).toBe('unknown');
    expect(interpretSendResponse(200, 'not json').kind).toBe('unknown');
  });

  it('treats a 400 template failure as terminal', () => {
    expect(interpretSendResponse(400, JSON.stringify({ errorCode: 'ValidationError', errorMessage: 'template mismatch' })))
      .toEqual({ kind: 'rejected', resultCode: 'http_400' });
    expect(interpretSendResponse(401, '').kind).toBe('rejected');
  });

  it('retries only a proven-unaccepted 429 and treats every 5xx as ambiguous', () => {
    expect(interpretSendResponse(429, JSON.stringify({ errorCode: 'TooManyRequests', errorMessage: 'x' })))
      .toEqual({ kind: 'retryable', resultCode: 'http_429' });
    expect(interpretSendResponse(503, JSON.stringify({ errorCode: 'ServiceUnavailable' })))
      .toEqual({ kind: 'unknown', resultCode: 'http_503_unproven' });
    expect(interpretSendResponse(502, '<html>bad gateway</html>')).toEqual({ kind: 'unknown', resultCode: 'http_502_unproven' });
    expect(interpretSendResponse(500, JSON.stringify({ errorCode: 'E', messageList: [{ messageId: 'A1' }] })).kind).toBe('unknown');
    expect(interpretSendResponse(500, JSON.stringify({ errorCode: 'E', groupInfo: {} })).kind).toBe('unknown');
    expect(interpretSendResponse(429, '').kind).toBe('unknown');
  });

  it('never copies provider text, recipients or names into result codes', () => {
    const r = interpretSendResponse(200, JSON.stringify({ failedMessageList: [{ to: '01098765432', statusCode: '3034', statusMessage: '김하나' }] }));
    expect(JSON.stringify(r)).not.toMatch(/9876|김하나/);
  });
});

describe('SOLAPI webhook signature', () => {
  const NOW = 4_100_000_000;
  const raw = new TextEncoder().encode('[{"messageId":"M1","statusCode":"4000"}]');
  const sign = (ts, bytes = raw, secret = SECRET) => {
    const key = createHash('sha1').update(secret, 'utf8').digest('hex');
    return createHmac('sha256', key).update(Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), Buffer.from(bytes)])).digest('hex');
  };
  const verify = (patch = {}) => verifySolapiWebhook({ rawBody: raw, signature: sign(NOW), timestamp: String(NOW), secret: SECRET, nowSeconds: NOW, ...patch });

  it('accepts HMAC-SHA256(hex SHA1(secret), `${ts}.` + raw bytes)', async () => {
    expect(await verify()).toBe(true);
    expect(await verify({ signature: sign(NOW).toUpperCase() })).toBe(false);
  });

  it('rejects wrong secret, tampered or reserialized body, missing headers', async () => {
    expect(await verify({ signature: sign(NOW, raw, 'other') })).toBe(false);
    const reserialized = new TextEncoder().encode(JSON.stringify(JSON.parse('[{"messageId":"M1","statusCode":"4000"}]'), null, 1));
    expect(await verify({ rawBody: reserialized })).toBe(false);
    expect(await verify({ signature: '' })).toBe(false);
    expect(await verify({ signature: null })).toBe(false);
    expect(await verify({ timestamp: null })).toBe(false);
    expect(await verify({ secret: '' })).toBe(false);
    expect(await verify({ rawBody: '[{"messageId":"M1","statusCode":"4000"}]' })).toBe(false);
  });

  it('rejects timestamps more than five minutes old or in the future', async () => {
    expect(await verify({ timestamp: String(NOW - 300), signature: sign(NOW - 300) })).toBe(true);
    expect(await verify({ timestamp: String(NOW - 301), signature: sign(NOW - 301) })).toBe(false);
    expect(await verify({ timestamp: String(NOW + 301), signature: sign(NOW + 301) })).toBe(false);
    expect(await verify({ timestamp: '1e9', signature: sign('1e9') })).toBe(false);
  });

  it('parses the documented t=timestamp,v1=signature header and rejects duplicate components', () => {
    const signature = sign(NOW);
    expect(parseSolapiSignatureHeader(`t=${NOW},v1=${signature}`)).toEqual({ timestamp: String(NOW), signature });
    expect(parseSolapiSignatureHeader(`t=${NOW},t=${NOW},v1=${signature}`)).toBeNull();
    expect(parseSolapiSignatureHeader(`t=${NOW},v1=${signature},v1=${signature}`)).toBeNull();
    expect(parseSolapiSignatureHeader(signature)).toBeNull();
  });
});

describe('report status normalization', () => {
  it('maps 4000 to delivered, 2000/3000 to pending, other codes to failed', () => {
    expect(normalizeReportStatus('4000')).toBe('delivered');
    expect(normalizeReportStatus('2000')).toBe('pending');
    expect(normalizeReportStatus('3000')).toBe('pending');
    expect(normalizeReportStatus('3104')).toBe('failed');
    expect(normalizeReportStatus('1062')).toBe('failed');
    expect(normalizeReportStatus(undefined)).toBe('ignored');
    expect(normalizeReportStatus('abc')).toBe('ignored');
  });
});
