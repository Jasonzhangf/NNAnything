"""Offline Chrome range-control exercise. Requires Python Playwright and Chrome."""
import argparse
import json
from playwright.sync_api import sync_playwright


def position(raw):
    value = int(raw)
    if not 0 <= value <= 100:
        raise argparse.ArgumentTypeError("position must be in 0..100")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("start", type=position)
    parser.add_argument("end", type=position)
    parser.add_argument("--show", action="store_true")
    args = parser.parse_args()
    if args.start == args.end:
        parser.error("choose two different positions")

    with sync_playwright() as runtime:
        browser = runtime.chromium.launch(channel="chrome", headless=not args.show)
        try:
            page = browser.new_page(offline=True)
            # Fixed geometry of this test control, in CSS pixels. No external page or profile.
            page.set_content(f"""
              <meta charset="utf-8">
              <style>
                body {{ margin:64px; font:20px system-ui }}
                input {{ display:block; appearance:none; width:420px; height:20px;
                         margin:24px 0; border-radius:12px; background:#ddeaff }}
                input::-webkit-slider-thumb {{ appearance:none; width:20px; height:20px;
                                               border-radius:50%; background:#2054b6 }}
              </style>
              <label>音量 <input type="range" min="0" max="100" value="{args.start}"></label>
              <output>{args.start}</output>
              <script>
                const control = document.querySelector('input');
                const events = [];
                for (const type of ['pointerdown','pointermove','pointerup','pointercancel'])
                  document.addEventListener(type, e => {{
                    if (e.isTrusted && (type !== 'pointermove' || e.buttons === 1)) events.push(type);
                  }});
                control.oninput = () => document.querySelector('output').textContent = control.value;
              </script>""")
            volume = page.get_by_role("slider", name="音量")
            box = volume.bounding_box()
            left, y = box["x"] + 10, box["y"] + 10
            page.mouse.move(left + 4 * args.start, y)
            page.mouse.down()
            try:
                page.mouse.move(left + 4 * args.end, y, steps=12)
            finally:
                page.mouse.up()
            events = page.evaluate("events")
            actual = int(volume.input_value())
            if (events[:1] != ["pointerdown"] or events[-1:] != ["pointerup"]
                    or set(events[1:-1]) != {"pointermove"} or actual != args.end
                    or page.locator("output").inner_text() != str(actual)):
                raise RuntimeError(f"range operation failed: {actual}, {events}")
            print(json.dumps({"start": args.start, "end": actual, "events": events}))
        finally:
            browser.close()


if __name__ == "__main__":
    main()
