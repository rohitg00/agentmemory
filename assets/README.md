# Viewer tour

[**The AgentMemory 0.9.37 candidate ranked first in six local retrieval comparisons**](../docs/benchmarks/2026-12-15-retrieval.md) on HotpotQA and LoCoMo against archived peer runs.

The 24-second recording follows a theme preference through the AgentMemory viewer. It opens the overview, searches memories, inspects the related crystal and explores the knowledge graph. The projects and activity are sample data.

The READMEs use the [dark](demo.gif) or [light](demo-light.gif) animation. Readers who prefer reduced motion see a still image in clients that support the media query. The [full recording](demo.mp4) is the same dark video the homepage plays.

## Refresh the README previews

Use the two homepage recordings as the source. Run these commands from the repository root with FFmpeg and Gifsicle installed. The previews keep the original duration at half the frame rate.

```bash
set -eo pipefail
for name in demo demo-light; do
  ffmpeg -v error -i "website/public/$name.mp4" \
    -filter_complex "[0:v]fps=25/2,split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" \
    -loop 0 -f gif - | gifsicle -O3 --careful -o "assets/$name.gif"
done
cp website/public/demo.mp4 assets/demo.mp4
cp assets/demo.gif website/public/demo.gif
```

Keep the public GIF path for existing links. When replacing the videos, refresh the matching posters in `website/public` too.
