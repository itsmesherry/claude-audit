# Generates media/demo.gif from a real run against examples/shop-api.
# Install: brew install vhs gifsicle
# Run:     npm run build && vhs media/demo.tape   (from the project root)
# Then:    gifsicle --batch --change-color '#0d1016' '#0d1117' media/demo.gif
#          (VHS's GIF palette rounds the background to #0d1016; this puts back
#          GitHub's exact dark page colour so no box edge shows.)

Output media/demo.gif

Set Shell "bash"
Set FontSize 15
Set Width 1200
Set Height 800
Set Padding 24
# Catppuccin Mocha on GitHub's dark page background (#0d1117), so the GIF
# blends into the README in dark mode.
Set Theme { "name": "Catppuccin Mocha (GitHub dark)", "background": "#0d1117", "foreground": "#cdd6f4", "cursor": "#f5e0dc", "selection": "#585b70", "black": "#45475a", "red": "#f38ba8", "green": "#a6e3a1", "yellow": "#f9e2af", "blue": "#89b4fa", "magenta": "#f5c2e7", "cyan": "#94e2d5", "white": "#bac2de", "brightBlack": "#585b70", "brightRed": "#f38ba8", "brightGreen": "#a6e3a1", "brightYellow": "#f9e2af", "brightBlue": "#89b4fa", "brightMagenta": "#f5c2e7", "brightCyan": "#94e2d5", "brightWhite": "#a6adc8" }
Set TypingSpeed 70ms
Set Framerate 15

# Use the local build under the name people will type. The real run prints
# everything in about 20 ms, which reads as a flash in a GIF, so the lines are
# shown 60 ms apart. The text itself is the tool's unmodified output.
Hide
Type `claude-audit() { FORCE_COLOR=3 node dist/index.js "$@" 2>/dev/null | while IFS= read -r line; do echo "$line"; sleep 0.06; done; }`
Enter
Type "PS1='$ ' && clear"
Enter
Sleep 500ms
Show

Sleep 1s
Type "claude-audit --static examples/shop-api"
Sleep 800ms
Enter
Sleep 9s
