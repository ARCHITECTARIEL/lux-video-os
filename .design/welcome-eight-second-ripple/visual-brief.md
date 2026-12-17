# Welcome hero repeating ripple

Status: approved for implementation

Make Kristian's welcome video the proof point for small-business visitors. Keep the existing typography, cobalt mist, frame, video, captions, actions and pricing. The supplied LUX toolkit and existing Welcome page are the visual references. Lazyweb examples from Vimeo, PlayPlay and Vidyard support putting the media proof beside the action. Keep the implementation original.

Create one clear silver-blue wave centered on the video every eight seconds. It fades in, clears the frame at peak, then disappears before the next cycle. Keep the mist and existing backlight static. The fallback uses an expanding CSS ellipse with the same phase and no pointer interception. Suppress the wave under reduced motion. A native motion toggle by the caption pauses it without affecting video playback. Suspend drawing while the video is offscreen or the tab is hidden and skip work during the quiet interval.

Keep copy ahead of video on mobile and preserve playback, captions, keyboard focus and touch targets. Verify two matching peaks eight seconds apart, a quiet interval, no WebGL, manual pause and changing reduced-motion preferences, and width checks at 1440, 768, 390 and 320 pixels. The tradeoff is one distinct repeated wave in place of continuous drifting motion.
