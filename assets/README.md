# Viewer tour

[**The AgentMemory 0.9.37 candidate ranked first in six local retrieval comparisons**](../docs/benchmarks/2026-12-15-retrieval.md) on HotpotQA and LoCoMo against archived peer runs.

The 24-second recording follows a theme preference through the AgentMemory viewer. It starts with the activity chart on Overview, searches memories, opens the related crystal and traces the preference in the Network and Flow views. The projects and activity are sample data.

The READMEs use the [dark](demo.gif) or [light](demo-light.gif) animation. Readers who prefer reduced motion see a still image in clients that support the media query. The [full recording](demo.mp4) is the same dark video the homepage plays.

## Refresh the README previews

Use the two homepage recordings as the source. Run these commands from the repository root with FFmpeg and Gifsicle installed. The previews keep the original duration at half the frame rate.

```bash
set -eo pipefail
for name in demo demo-light; do
  ffmpeg -y -v error -i "website/public/$name.mp4" \
    -frames:v 1 -q:v 3 -pix_fmt yuvj420p "website/public/$name-poster.jpg"
  ffmpeg -v error -i "website/public/$name.mp4" \
    -filter_complex "[0:v]fps=25/2,split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" \
    -loop 0 -f gif - | gifsicle -O3 -Okeep-empty --careful -o "assets/$name.gif"
done
cp website/public/demo.mp4 assets/demo.mp4
cp assets/demo.gif website/public/demo.gif
```

Each poster uses the first frame of its recording. `-Okeep-empty` keeps all 300 frames of each GIF, including pauses. Keep the public GIF path for existing links.
