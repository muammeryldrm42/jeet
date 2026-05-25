/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    './app/**/*.{js,ts,jsx,tsx,mdx}',
    './components/**/*.{js,ts,jsx,tsx,mdx}'
  ],
  theme: {
    extend: {
      fontFamily: {
        display: ['var(--font-display)'],
        mono: ['var(--font-mono)'],
        body: ['var(--font-body)']
      },
      colors: {
        bg: '#0a0014',
        ink: '#f5e6ff',
        acid: '#c6ff00',
        blood: '#ff2e63',
        toxic: '#39ff14',
        cyber: '#b400ff',
        amber: '#ffb800'
      }
    }
  },
  plugins: []
};
