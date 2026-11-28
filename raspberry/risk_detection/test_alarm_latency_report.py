import io
import unittest

from risk_detection.alarm_latency_report import parse, report, trials


LOG = """\
100.000 firebomba/room/1/alarm/status {"state":"OFF"}
100.500 firebomba/room/1/flame {"flame_detected":0}
101.000 firebomba/room/1/flame {"flame_detected":1}
101.010 firebomba/room/1/alarm/command {"room_id":"1","command":"ON","risk_level":"Critical"}
101.150 firebomba/room/1/alarm/status {"state":"ON","source":"risk"}
101.200 firebomba/room/1/flame {"flame_detected":1}
102.000 firebomba/room/1/alarm/command {"room_id":"1","command":"OFF"}
102.100 firebomba/room/1/alarm/status {"state":"OFF"}
110.000 firebomba/room/1/flame {"flame_detected":1}
110.400 firebomba/room/1/flame {"flame_detected":0}
120.000 firebomba/room/1/flame {"flame_detected":1}
120.020 firebomba/room/1/alarm/command {"command":"ON"}
120.200 firebomba/room/1/alarm/status {"state":"ON","source":"risk"}
not an mqtt line
121.000 firebomba/room/2/flame {not json
"""


class AlarmLatencyReportTests(unittest.TestCase):
    def test_pairs_each_flame_trigger_with_the_led_turning_on(self):
        results = trials(parse(io.StringIO(LOG)))
        self.assertEqual(len(results), 2, "the trial whose flame was removed early is dropped")
        first, second = results
        self.assertEqual((first["flame"], first["command"], first["led"]), (101.0, 101.01, 101.15))
        self.assertEqual(second["flame"], 120.0, "a repeated flame while the LED is on is not a new trial")
        self.assertEqual(first["source"], "risk")

    def test_prints_per_trial_times_and_a_summary(self):
        out = io.StringIO()
        report(trials(parse(io.StringIO(LOG))), out)
        text = out.getvalue()
        self.assertIn("total: n=2", text)
        self.assertRegex(text, r"\n\s+1\s+1\s+risk\s+10\s+140\s+150\n")

    def test_says_so_when_there_is_nothing_to_report(self):
        out = io.StringIO()
        report([], out)
        self.assertIn("No completed trials", out.getvalue())


if __name__ == "__main__":
    unittest.main()
