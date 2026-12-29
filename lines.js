// MTA Service Map — line families, colors, and service patterns.
//
// Edit this file to add/rename layers or recolor lines.
// Colors follow the official MTA subway palette (via NYC Planning layers API).
//
// Each family groups the service patterns ("1-2-3", "4-5-6", ...) present in
// data/routes.geojson (feature property "name"). Patterns not listed here are
// still drawn, using the fallback color.

const LINE_FAMILIES = [
  { id: 'bway7', label: '1 · 2 · 3',        color: '#EE352E', patterns: ['1', '1-2-3', '2', '2-3', '3'] },
  { id: 'lex',   label: '4 · 5 · 6',        color: '#00933C', patterns: ['4', '4-5', '4-5-6', '5', '6'] },
  { id: 'flush', label: '7',                color: '#B933AD', patterns: ['7'] },
  { id: '8th',   label: 'A · C · E',        color: '#0039A6', patterns: ['A', 'A-C', 'A-C-E', 'E'] },
  { id: '6th',   label: 'B · D · F · M',    color: '#FF6319', patterns: ['B', 'B-D', 'B-D-F-M', 'D', 'F', 'F-M', 'M'] },
  { id: 'gars',  label: 'G',                color: '#6CC045', patterns: ['G'] },
  { id: 'nassau',label: 'J · Z',            color: '#996633', patterns: ['J-Z'] },
  { id: 'l',     label: 'L',                color: '#A7A9AC', patterns: ['L'] },
  { id: 'bway',  label: 'N · Q · R',        color: '#FCCC0A', patterns: ['N', 'N-Q', 'N-Q-R', 'N-R', 'Q', 'R'] },
  { id: 'shut',  label: 'Shuttles (S · SI)', color: '#808183', patterns: ['S', 'SI'] },
];

// Per-pattern color (service patterns in data/routes.geojson).
const PATTERN_COLORS = {
  '1': '#EE352E', '1-2-3': '#EE352E', '2': '#EE352E', '2-3': '#EE352E', '3': '#EE352E',
  '4': '#00933C', '4-5': '#00933C', '4-5-6': '#00933C', '5': '#00933C', '6': '#00933C',
  '7': '#B933AD',
  'A': '#0039A6', 'A-C': '#0039A6', 'A-C-E': '#0039A6', 'E': '#0039A6',
  'B': '#FF6319', 'B-D': '#FF6319', 'B-D-F-M': '#FF6319', 'D': '#FF6319',
  'F': '#FF6319', 'F-M': '#FF6319', 'M': '#FF6319',
  'G': '#6CC045',
  'J-Z': '#996633',
  'L': '#A7A9AC',
  'N': '#FCCC0A', 'N-Q': '#FCCC0A', 'N-Q-R': '#FCCC0A', 'N-R': '#FCCC0A',
  'Q': '#FCCC0A', 'R': '#FCCC0A',
  'S': '#808183',
  'SI': '#0039A6',
};