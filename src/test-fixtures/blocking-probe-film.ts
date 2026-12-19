/**
 * The probe film: three shots, ten seconds. The SAME film and the SAME expected
 * numbers stand in Stvorio's player test (src/lib/blocking-film/probe-film.ts
 * there), so the player and Senka's check cannot drift apart unnoticed.
 * Change one, change both.
 */
import type { BlockingFilm } from '../blocking-film.ts';

export const PROBE_FILM: BlockingFilm = {
  film: { name: 'proba-tri-sota', fps: 24, width: 1280, height: 720 },
  world: {
    background: '#c8ccd0',
    ground: { square_m: 1, half_extent_m: 30, colors: ['#b4b4b4', '#6e6e6e'] },
    light: { direction_to_light: [-0.4, -0.6, 0.7], ambient: 0.45 },
  },
  objects: [
    { id: 'hero', shape: 'box', size_xyz_m: [0.5, 0.35, 1.8], color: '#d02828' },
    { id: 'can', shape: 'cylinder', radius_m: 0.3, height_m: 1, color: '#2878d0' },
    { id: 'disc', shape: 'cylinder', radius_m: 0.6, height_m: 0.08, color: '#e0c020' },
  ],
  shots: [
    {
      id: 1,
      name: 'push in on a standing hero',
      seconds: 3,
      camera: {
        keys: [
          { t: 0, pos: [0, -9, 1.7], look_at: [0, 0, 0.9], fov_v_deg: 40 },
          { t: 3, pos: [0, -4.5, 1.5], look_at: [0, 0, 0.9], fov_v_deg: 40 },
        ],
      },
      objects: {
        hero: { keys: [{ t: 0, pos: [0, 0, 0], yaw_deg: 0 }] },
        can: { keys: [{ t: 0, pos: [1.6, 1, 0], yaw_deg: 0 }] },
        disc: { keys: [{ t: 0, pos: [-1.5, 0.5, 0], yaw_deg: 0 }] },
      },
    },
    {
      id: 2,
      name: 'track beside a walking hero',
      seconds: 4,
      camera: {
        keys: [
          { t: 0, pos: [-5, -0.5, 1.4], look_at: [0, 0, 0.9], fov_v_deg: 35 },
          { t: 4, pos: [-5, 5.5, 1.4], look_at: [0, 6, 0.9], fov_v_deg: 35 },
        ],
      },
      objects: {
        hero: {
          keys: [
            { t: 0, pos: [0, 0, 0], yaw_deg: 0 },
            { t: 4, pos: [0, 6, 0], yaw_deg: 0 },
          ],
        },
        can: { keys: [{ t: 0, pos: [2.4, 8.4, 0], yaw_deg: 0 }] },
        disc: { keys: [{ t: 0, pos: [-1, 3, 0], yaw_deg: 0 }] },
      },
    },
    {
      id: 3,
      name: 'orbit and rise around the hero while it turns',
      seconds: 3,
      camera: {
        keys: [
          { t: 0, pos: [-6.062, 2.5, 1.2], look_at: [0, 6, 0.9], fov_v_deg: 40 },
          { t: 0.5, pos: [-5.362, 1.5, 1.7], look_at: [0, 6, 0.9], fov_v_deg: 40 },
          { t: 1, pos: [-4.5, 0.638, 2.2], look_at: [0, 6, 0.9], fov_v_deg: 40 },
          { t: 1.5, pos: [-3.5, -0.062, 2.7], look_at: [0, 6, 0.9], fov_v_deg: 40 },
          { t: 2, pos: [-2.394, -0.578, 3.2], look_at: [0, 6, 0.9], fov_v_deg: 40 },
          { t: 2.5, pos: [-1.216, -0.894, 3.7], look_at: [0, 6, 0.9], fov_v_deg: 40 },
          { t: 3, pos: [0, -1, 4.2], look_at: [0, 6, 0.9], fov_v_deg: 40 },
        ],
      },
      objects: {
        hero: {
          keys: [
            { t: 0, pos: [0, 6, 0], yaw_deg: 0 },
            { t: 3, pos: [0, 6, 0], yaw_deg: 90 },
          ],
        },
        can: { keys: [{ t: 0, pos: [2.4, 8.4, 0], yaw_deg: 0 }] },
        disc: { keys: [{ t: 0, pos: [-1.5, 4, 0], yaw_deg: 0 }] },
      },
    },
  ],
};

/** shot is the 0-based index. Computed once from the description's own maths (phase 0 reference), to six decimals. */
export const PROBE_EXPECTED = [
  { shot: 0, frame: 0, id: 'hero', x: 0.5, y: 0.5, in_frame: true },
  { shot: 0, frame: 71, id: 'disc', x: 0.277546, y: 0.707519, in_frame: true },
  { shot: 1, frame: 48, id: 'can', x: -0.072464, y: 0.521482, in_frame: false },
  { shot: 2, frame: 71, id: 'disc', x: 0.317996, y: 0.85932, in_frame: true },
] as const;
