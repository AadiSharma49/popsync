// Free, legal open movies (Blender Foundation, CC BY) from Wikimedia Commons.
// Rooms play them through the Popsync server (/media/<id>/<webm|mov>), which downloads
// each film once and serves it to everyone. Landing-page previews stream directly.
// Loaded by the browser (window.POPSYNC_*) and by server.js (require).
(() => {
  const root = typeof window !== 'undefined' ? window : globalThis;
  const T = 'https://upload.wikimedia.org/wikipedia/commons/transcoded';
  const P = 'https://thumb.wikimedia.org/wikipedia/commons/thumb';
  const film = (id, title, year, mins, genre, path, file, webmRes, credit) => ({
    id, title, year, mins, genre, credit,
    url: `/media/${id}/webm`, // VP9 WebM via the server cache
    alt: `/media/${id}/mov`,  // MPEG-4 fallback for browsers without WebM (older iPhones)
    source: {
      webm: `${T}/${path}/${file}/${file}.${webmRes}.vp9.webm`,
      mov: `${T}/${path}/${file}/${file}.360p.mpeg4.mov`,
    },
    poster: `${P}/${path}/${file}/960px-${file}.jpg`,
    preview: `${T}/${path}/${file}/${file}.480p.vp9.webm`,
  });
  root.POPSYNC_CATALOG = [
    film('sintel', 'Sintel', 2010, 15, 'Fantasy · Adventure', 'f/f1', 'Sintel_movie_4K.webm', '720p',
      '© Blender Foundation · durian.blender.org · CC BY 3.0'),
    film('tears', 'Tears of Steel', 2012, 12, 'Sci-fi · Action', '1/10',
      'Tears_of_Steel_in_4k_-_Official_Blender_Foundation_release.webm', '720p',
      '© Blender Foundation · mango.blender.org · CC BY 3.0'),
    film('bunny', 'Big Buck Bunny', 2008, 10, 'Comedy · Family', 'c/c0', 'Big_Buck_Bunny_4K.webm', '720p',
      '© Blender Foundation · peach.blender.org · CC BY 3.0'),
    film('elephants', 'Elephants Dream', 2006, 11, 'Surreal · Sci-fi', 'a/a2', 'Elephants_Dream_%282006%29.webm', '480p',
      '© Blender Foundation · orange.blender.org · CC BY 2.5'),
  ];

  // Streaming platforms for "Watch on a platform" mode. Popsync never streams their
  // content; everyone opens their own account and Popsync counts you in together.
  root.POPSYNC_PLATFORMS = [
    { id: 'jiohotstar', name: 'JioHotstar', color: '#1f80e0', home: 'https://www.hotstar.com' },
    { id: 'netflix', name: 'Netflix', color: '#e50914', home: 'https://www.netflix.com' },
    { id: 'prime', name: 'Prime Video', color: '#00a8e1', home: 'https://www.primevideo.com' },
    { id: 'youtube', name: 'YouTube', color: '#ff0033', home: 'https://www.youtube.com' },
    { id: 'zee5', name: 'ZEE5', color: '#8230c6', home: 'https://www.zee5.com' },
    { id: 'sonyliv', name: 'SonyLIV', color: '#e8b33c', home: 'https://www.sonyliv.com' },
    { id: 'other', name: 'Other app', color: '#8e8e93', home: '' },
  ];
})();
