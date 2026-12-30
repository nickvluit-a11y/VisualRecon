// BikeNYC-style circular rotating bottom-left radar mini-map & compass dial:
// Shows surrounding canals, parks, streets, active GPX trace, Domtoren pin, and rotating 'N' compass badge.

export class RadarMiniMap {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext('2d') : null;
    this.roads = [];
    this.water = [];
    this.parks = [];
    this.routePts = [];
    this.domPt = null;
    this.rangeM = 175;
    this.lastDrawMs = 0;
  }

  setWorld({ recon, project, routeWorld }) {
    this.routePts = routeWorld || [];
    this.domPt = recon?.domtoren ? project([recon.domtoren.lat, recon.domtoren.lon]) : null;

    this.roads = [];
    for (const r of recon?.roads || []) {
      if (!r.coords || r.coords.length < 2) continue;
      const pts = r.coords.map(project);
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const [x, z] of pts) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (z < z0) z0 = z;
        if (z > z1) z1 = z;
      }
      this.roads.push({
        pts,
        x0, x1, z0, z1,
        isCycle: r.subcls === 'cycleway' || Boolean(r.hasBikeLane),
        isUnpaved: !r.isPaved || r.cls === 'track',
        isMajor: ['motorway', 'trunk', 'primary', 'secondary', 'tertiary'].includes(r.cls),
      });
    }

    this.water = (recon?.waterPolys || []).map((wp) => {
      const pts = wp.outer.map(project);
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const [x, z] of pts) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (z < z0) z0 = z;
        if (z > z1) z1 = z;
      }
      return { pts, x0, x1, z0, z1 };
    });

    this.parks = [...(recon?.parkPolys || []).slice(0, 120), ...(recon?.woodPolys || []).slice(0, 120)].map((pp) => {
      const pts = pp.outer.map(project);
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const [x, z] of pts) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (z < z0) z0 = z;
        if (z > z1) z1 = z;
      }
      return { pts, x0, x1, z0, z1 };
    });
    this.lastDrawMs = 0;
  }

  render(rx, rz, yaw, traffic = null) {
    if (!this.ctx || !this.canvas) return;
    const now = performance.now();
    if (now - this.lastDrawMs < 48) return; // Smooth ~20fps radar updates without taxing CPU
    this.lastDrawMs = now;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cssSize = this.canvas.clientWidth || 124;
    const pxSize = Math.round(cssSize * dpr);
    if (this.canvas.width !== pxSize || this.canvas.height !== pxSize) {
      this.canvas.width = pxSize;
      this.canvas.height = pxSize;
    }

    const ctx = this.ctx;
    const half = pxSize * 0.5;
    const radius = half - 6 * dpr;
    const scale = radius / this.rangeM;
    const reach = this.rangeM * 1.25;

    ctx.clearRect(0, 0, pxSize, pxSize);

    // Transform world (x, z) -> rider-heading-up radar coordinates!
    // Forward vector in Three.js world is (fx = sin(yaw), fz = cos(yaw))
    // Right-hand vector is (rx_v = -fz = -cos(yaw), rz_v = fx = sin(yaw))
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const rightX = -fz;
    const rightZ = fx;

    const toScreen = (wx, wz) => {
      const dx = wx - rx;
      const dz = wz - rz;
      const screenRight = (dx * rightX + dz * rightZ) * scale;
      const screenFwd = (dx * fx + dz * fz) * scale;
      return [half + screenRight, half - screenFwd];
    };

    // Circular clipped radar interior
    ctx.save();
    ctx.beginPath();
    ctx.arc(half, half, radius, 0, Math.PI * 2);
    ctx.fillStyle = '#181e24';
    ctx.fill();
    ctx.clip();

    // 1. Parks & Forests
    ctx.fillStyle = '#243829';
    for (const p of this.parks) {
      if (p.x1 < rx - reach || p.x0 > rx + reach || p.z1 < rz - reach || p.z0 > rz + reach) continue;
      ctx.beginPath();
      p.pts.forEach(([x, z], i) => {
        const [sx, sy] = toScreen(x, z);
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      });
      ctx.closePath();
      ctx.fill();
    }

    // 2. Canal & River Water Polygons
    ctx.fillStyle = '#224a59';
    for (const w of this.water) {
      if (w.x1 < rx - reach || w.x0 > rx + reach || w.z1 < rz - reach || w.z0 > rz + reach) continue;
      ctx.beginPath();
      w.pts.forEach(([x, z], i) => {
        const [sx, sy] = toScreen(x, z);
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      });
      ctx.closePath();
      ctx.fill();
    }

    // 3. Streets, Red Cycleways & Forest Gravel Tracks
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const r of this.roads) {
      if (r.x1 < rx - reach || r.x0 > rx + reach || r.z1 < rz - reach || r.z0 > rz + reach) continue;
      ctx.strokeStyle = r.isCycle
        ? '#b84c42'
        : r.isUnpaved
          ? '#6d5c3d'
          : r.isMajor
            ? '#586472'
            : '#3d4651';
      ctx.lineWidth = (r.isMajor ? 3.2 : r.isCycle ? 2.1 : r.isUnpaved ? 1.6 : 2.1) * dpr;
      ctx.beginPath();
      r.pts.forEach(([x, z], i) => {
        const [sx, sy] = toScreen(x, z);
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      });
      ctx.stroke();
    }

    // 4. Active GPX Route Line
    if (this.routePts.length >= 2) {
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 2.8 * dpr;
      ctx.beginPath();
      let started = false;
      const step = this.routePts.length > 1800 ? 3 : 2;
      for (let i = 0; i < this.routePts.length; i += step) {
        const [x, z] = this.routePts[i];
        if (Math.abs(x - rx) > reach * 1.6 && Math.abs(z - rz) > reach * 1.6) {
          started = false;
          continue;
        }
        const [sx, sy] = toScreen(x, z);
        if (!started) {
          ctx.moveTo(sx, sy);
          started = true;
        } else {
          ctx.lineTo(sx, sy);
        }
      }
      ctx.stroke();
    }

    // 4b. Live Moving Cars & Fellow Cyclists (fietsendoorutrecht-style radar dots!)
    if (traffic) {
      ctx.fillStyle = '#fb923c';
      for (const c of traffic.cars || []) {
        if (Math.abs(c.x - rx) > reach || Math.abs(c.z - rz) > reach) continue;
        const [sx, sy] = toScreen(c.x, c.z);
        ctx.beginPath();
        ctx.arc(sx, sy, 2.1 * dpr, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = '#38bdf8';
      for (const b of traffic.cyclists || []) {
        if (Math.abs(b.x - rx) > reach || Math.abs(b.z - rz) > reach) continue;
        const [sx, sy] = toScreen(b.x, b.z);
        ctx.beginPath();
        ctx.arc(sx, sy, 1.7 * dpr, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 5. Domtoren Golden Star Marker if nearby
    if (this.domPt) {
      const [dx, dy] = toScreen(this.domPt[0], this.domPt[1]);
      if (Math.hypot(dx - half, dy - half) < radius - 4 * dpr) {
        ctx.fillStyle = '#fbbf24';
        ctx.beginPath();
        ctx.arc(dx, dy, 3.6 * dpr, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 6. Subtle forward FOV cone + center rider arrow
    const fovGrad = ctx.createRadialGradient(half, half, 2 * dpr, half, half, 42 * dpr);
    fovGrad.addColorStop(0, 'rgba(255, 255, 255, 0.22)');
    fovGrad.addColorStop(1, 'rgba(255, 255, 255, 0.0)');
    ctx.fillStyle = fovGrad;
    ctx.beginPath();
    ctx.moveTo(half, half);
    ctx.arc(half, half, 42 * dpr, -Math.PI * 0.5 - 0.52, -Math.PI * 0.5 + 0.52);
    ctx.closePath();
    ctx.fill();

    // Center rider chevron pointing UP
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(half, half - 6.5 * dpr);
    ctx.lineTo(half + 5.2 * dpr, half + 5.2 * dpr);
    ctx.lineTo(half, half + 2.5 * dpr);
    ctx.lineTo(half - 5.2 * dpr, half + 5.2 * dpr);
    ctx.closePath();
    ctx.fill();

    ctx.restore();

    // Outer circular bezel ring
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 1.8 * dpr;
    ctx.beginPath();
    ctx.arc(half, half, radius, 0, Math.PI * 2);
    ctx.stroke();

    // Rotating North ('N') compass badge on outer bezel!
    // World North is -Z (dx=0, dz=-1) -> screenX = half + (-rightZ)*scale, screenY = half - (-fz)*scale:
    const northRight = -rightZ;
    const northFwd = -fz;
    const nAng = Math.atan2(-northFwd, northRight); // Canvas angle: atan2(dy, dx) where Up is -PI/2!
    const nx = half + Math.cos(nAng) * radius;
    const ny = half + Math.sin(nAng) * radius;

    ctx.fillStyle = '#1f2730';
    ctx.beginPath();
    ctx.arc(nx, ny, 8.5 * dpr, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.28)';
    ctx.lineWidth = 1.2 * dpr;
    ctx.stroke();

    ctx.fillStyle = '#f87171';
    ctx.font = `700 ${Math.round(9.5 * dpr)}px "Plus Jakarta Sans", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', nx, ny + 0.5 * dpr);
  }
}
