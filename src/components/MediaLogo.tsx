import React, { useState } from 'react';
import type { MediaSource } from '../types';
import { resolveDisplayImage } from '../api/client';

const MONOGRAM_PALETTE = [
  '#4f772d',
  '#3b7a9e',
  '#b86b35',
  '#76619e',
  '#a85772',
  '#4e8a6b',
  '#5e768f',
  '#9e6b43',
  '#4778b3',
  '#6b8c4e',
];

function pickMonogramColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return MONOGRAM_PALETTE[hash % MONOGRAM_PALETTE.length];
}

function getFirstChar(name: string): string {
  const trimmed = (name || '').trim();
  if (!trimmed) return '?';
  const ch = Array.from(trimmed)[0];
  return /[a-z]/i.test(ch) ? ch.toUpperCase() : ch;
}

interface MediaLogoProps {
  source: MediaSource;
  size?: number;
}

export const MediaLogo: React.FC<MediaLogoProps> = ({ source, size = 22 }) => {
  const [imgFailed, setImgFailed] = useState(false);

  if (source.logo && !imgFailed) {
    return (
      <img
        className="sidebar-source-icon"
        style={{ width: size, height: size }}
        src={resolveDisplayImage(source.logo)}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setImgFailed(true)}
      />
    );
  }

  return (
    <span
      className="sidebar-source-monogram"
      style={{
        width: size,
        height: size,
        fontSize: Math.max(10, Math.round(size * 0.52)),
        background: pickMonogramColor(`${source.id}:${source.name}`),
      }}
      aria-hidden="true"
    >
      {getFirstChar(source.name)}
    </span>
  );
};
