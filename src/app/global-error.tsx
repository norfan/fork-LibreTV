'use client';

import { useEffect, useState } from 'react';

/**
 * 根布局级错误兜底：layout 本身崩溃时启用，必须自带 <html>/<body>。
 * 此时主题脚本等均已失效，用内联样式保证基本可读。
 *
 * 关键改动：把真实错误信息（message + stack + digest）显示出来，
 * 否则一旦出现「应用发生严重错误」，用户只能看到一句无法定位的提示。
 * 现在会把具体错误文案暴露出来，并支持一键复制，便于回传定位根因。
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    // 真实错误打到控制台，开发者工具 / 日志里可查
    console.error('[GlobalError] 捕获到未处理的渲染错误：', error);
  }, [error]);

  const details = [error?.message, error?.stack, error?.digest].filter(Boolean).join('\n\n');

  const copyError = async () => {
    try {
      await navigator.clipboard.writeText(details || '（无可用错误信息）');
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <html lang="zh-CN">
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 12,
          background: '#0b101a',
          color: '#c9d1d9',
          fontFamily: 'system-ui, sans-serif',
          textAlign: 'center',
          padding: 16,
        }}
      >
        <p style={{ margin: 0, fontSize: 14 }}>应用发生严重错误，请刷新页面重试。</p>

        {error?.message && (
          <p
            style={{
              margin: 0,
              fontSize: 12,
              color: '#ff9b9b',
              maxWidth: '90%',
              wordBreak: 'break-word',
              whiteSpace: 'pre-wrap',
            }}
          >
            {error.message}
          </p>
        )}

        {error?.digest && (
          <p style={{ margin: 0, fontSize: 11, color: '#6b7f99' }}>错误编号：{error.digest}</p>
        )}

        {error?.stack && (
          <details
            style={{
              maxWidth: '92%',
              maxHeight: '40vh',
              overflow: 'auto',
              textAlign: 'left',
              background: '#11161f',
              border: '1px solid #2a3441',
              borderRadius: 8,
              padding: '8px 10px',
            }}
          >
            <summary style={{ cursor: 'pointer', fontSize: 12, color: '#8aa0bd' }}>查看错误堆栈</summary>
            <pre
              style={{
                margin: '8px 0 0',
                fontSize: 10,
                lineHeight: 1.4,
                color: '#8aa0bd',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              {error.stack}
            </pre>
          </details>
        )}

        <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
          <button
            onClick={reset}
            style={{
              padding: '6px 16px',
              borderRadius: 6,
              border: '1px solid #2a3441',
              background: '#151b26',
              color: '#c9d1d9',
              cursor: 'pointer',
            }}
          >
            刷新
          </button>
          {details && (
            <button
              onClick={copyError}
              style={{
                padding: '6px 16px',
                borderRadius: 6,
                border: '1px solid #2a3441',
                background: '#151b26',
                color: '#c9d1d9',
                cursor: 'pointer',
              }}
            >
              {copied ? '已复制' : '复制错误信息'}
            </button>
          )}
        </div>
      </body>
    </html>
  );
}
