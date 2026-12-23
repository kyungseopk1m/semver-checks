import { Chart, type ChartConfiguration } from 'chart.js';
const config: ChartConfiguration<'bar'> = {
  type: 'bar', data: { labels: ['A'], datasets: [{ data: [2] }] }, options: { responsive: true },
};
export function draw(canvas: HTMLCanvasElement) { return new Chart(canvas, config); }
