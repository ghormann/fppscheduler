/**
 * scheduler — main show scheduler for the FPP Christmas display.
 *
 * Two entry points are called on a timer from index.js:
 *   doScheduleCheck() — runs every ~0.5 s.  Polls FPP for current playback
 *     status and decides what to start next based on: time of day, admin
 *     overrides, the name-display queue, internal interstitial playlists,
 *     and the top-voted song.
 *   doNameCheck()     — runs every few seconds.  Triggers name-sequence
 *     generation and broadcasts an estimated wait time to the MQTT bus.
 *
 * isDisplayHours() controls whether the show is active.  It returns true
 * during the nightly display windows and on special calendar dates:
 * Christmas Eve after 5 pm, Christmas morning before 1 am, New Year's Eve
 * after 5 pm, New Year's Day before 1 am, and whenever debug mode is on.
 */
"use strict";
const dataModel = require("./model.js");
const moment = require("moment");
const mymqtt = require("./mymqtt.js");
const fpplib = require("./fpp.js");
const { default: mqtt } = require("mqtt");

const fpp = new fpplib.FPPApi(process.env.FPP_HOST);

/**
 * Builds an estimate payload.  If `msg` is null a message is auto-generated
 * from `seconds`.  Negative seconds are clamped to 0; estimates over 10
 * minutes use a fixed "about 10 minutes" message to avoid alarming visitors.
 *
 * @param {number}      seconds  Estimated seconds until the name plays
 * @param {string|null} msg      Override message, or null to auto-generate
 */
function buildEstimate(seconds, msg) {
    if (seconds < 0) {
        seconds = 0;
        msg = "Unable to estimate";
    }

    if (msg == null) {
        if (seconds < 60) {
            msg = "in about " + seconds + " seconds";
        } else {
            let minutes = Math.round(seconds / 60);
            msg = "in about " + minutes + " minutes";
            if (minutes > 10) {
                msg = "about 10 minutes after name submitted";
            }
        }
    }

    return {
        estimated_seconds: seconds,
        message: msg
    };
}

/**
 * Publishes when the names already queued (or rendered) will play, for the
 * website.  When Internal_Wish_Name is playing the estimate is always "now".
 */
function setNameEstimate(seconds, msg) {
    if (dataModel.current.song === "Internal_Wish_Name") {
        seconds = 0;
        msg = "now";
    }
    mymqtt.sendNameEstimates(buildEstimate(seconds, msg));
}

/**
 * Publishes when a name texted right now will play, for the SMS reply.
 * Unlike setNameEstimate() this never says "now" during playback: a batch
 * that is already chosen does not include the new name.
 */
function setNewNameEstimate(seconds, msg) {
    mymqtt.sendNewNameEstimates(buildEstimate(seconds, msg));
}

/** Publishes the same estimate for queued names and newly texted names. */
function setBothEstimates(seconds, msg) {
    setNameEstimate(seconds, msg);
    setNewNameEstimate(seconds, msg);
}

// Countdown seconds: start rendering the midnight names, and stop other name work
const MIDNIGHT_GEN_SECS = 150;
const MIDNIGHT_QUIET_SECS = 400;
const MIDNIGHT_STATUSES = ["PENDING_MIDNIGHT", "GENERATING_MIDNIGHT", "READY_MIDNIGHT"];
// How often to repeat RESET_MIDNIGHT while a midnight status is left over
const MIDNIGHT_RESET_EVERY_MS = 10000;
let lastMidnightReset = 0;

// Wish_Name.fseq runs about 64 seconds
const WISH_NAME_SECS = 65;
// Typical time to render and upload a name batch
const NAME_GEN_SECS = 35;

/**
 * Estimates the wait for a name submitted while a batch is PENDING,
 * GENERATING or READY.  That batch already has its names, so the new name
 * waits for the next one: the current batch has to render and play, then the
 * IDLE rules apply (max_dur after the name arrives, 4 minutes after the last
 * name play).
 *
 * @param {number} diff_secs  Seconds since the oldest queued name arrived
 * @param {number} max_dur    Queue-depth dependent wait in ms (see doNameCheck)
 */
function busyNameEstimate(diff_secs, max_dur) {
    let batch_done; // seconds until the current batch finishes playing
    if (dataModel.current.sequence === "Wish_Name.fseq") {
        batch_done = dataModel.seconds_remaining;
    } else if (dataModel.nameQueue.status === "READY") {
        batch_done = dataModel.seconds_remaining + WISH_NAME_SECS;
    } else {
        let gen_dur_secs = (Date.now() - dataModel.current.lastNameGen) / 1000;
        if (dataModel.nameQueue.status === "PENDING") {
            gen_dur_secs = 0;
        }
        batch_done = Math.max(NAME_GEN_SECS - gen_dur_secs, dataModel.seconds_remaining) + WISH_NAME_SECS;
    }
    return Math.round(Math.max(max_dur / 1000 - diff_secs, batch_done + 240));
}

/**
 * Clears a midnight status the name generator was left in, so it can't
 * block regular names or the next midnight. That happens after a rehearsal
 * (GREGSLIGHTS_TARGET_IN) that was stopped part way, a render that finished
 * after Internal_Midnight, or last midnight (Christmas, before New Year's).
 * Only done well away from a midnight:
 *   • while the clock is above MIDNIGHT_QUIET_SECS, or
 *   • after zero, once Internal_Midnight has played (or won't, because this
 *     process never saw the count reach zero).
 * Repeated every MIDNIGHT_RESET_EVERY_MS until the status changes.
 */
function clearStaleMidnight() {
    if (!MIDNIGHT_STATUSES.includes(dataModel.current.nameStatus)) {
        return;
    }
    let clock = dataModel.clock;
    let beforeMidnight = clock.time > MIDNIGHT_QUIET_SECS;
    let afterMidnight = clock.time <= 0 && dataModel.current.song !== "Internal_Midnight"
        && (clock.startedMidnight || !clock.seenCountdown);
    if (!beforeMidnight && !afterMidnight) {
        return;
    }
    if (Date.now() - lastMidnightReset < MIDNIGHT_RESET_EVERY_MS) {
        return;
    }
    lastMidnightReset = Date.now();
    console.log("Clearing leftover midnight name status " + dataModel.current.nameStatus);
    mymqtt.sendNameAction("RESET_MIDNIGHT");
}

/**
 * Called every few seconds to manage name-sequence generation.
 * Handles three distinct situations:
 *   1. Outside display hours — sends a "show not started" estimate.
 *   2. Near midnight (clock < 150 s) — forces a GENERATE_MIDNIGHT action
 *      (repeated until the render has started, in case one is lost).
 *   3. Normal hours (IDLE queue) — triggers GENERATE when the queue has been
 *      waiting too long relative to current queue depth.
 */
function doNameCheck() {
    clearStaleMidnight();

    if (!dataModel.current.isDisplayHours) {
        setBothEstimates(0, "10 minutes after show starts");
        return 0;
    }

    if (!dataModel.current.enabled) {
        setBothEstimates(0, "Show is disabled");
        return 0;
    }

    // Genereate Midnight!
    if (dataModel.clock.time < MIDNIGHT_GEN_SECS && dataModel.clock.time > 0) {
        setBothEstimates(dataModel.clock.time);
        if (!MIDNIGHT_STATUSES.includes(dataModel.current.nameStatus)) {
            console.log("Force Midnight name generation");
            mymqtt.sendNameAction("GENERATE_MIDNIGHT");
        }

        return; // Don't do other name checks
    } else if (dataModel.clock.time < MIDNIGHT_QUIET_SECS && dataModel.clock.time > 0) {
        setBothEstimates(dataModel.clock.time);
        return; // Don't want to mess up midnight
    }

    if (dataModel.current.nameStatus == "READY") {
        setNameEstimate(dataModel.seconds_remaining);
    }

    if (dataModel.current.nameStatus == "GENERATING") {
        let gen_dur_secs = (moment().toDate() - dataModel.current.lastNameGen) / 1000;
        if ((35 - gen_dur_secs) < dataModel.seconds_remaining) {
            setNameEstimate(dataModel.seconds_remaining);
        }
    }

    // If there is a name in the queue, use its date.
    // If not, use when names was last genereated
    let when = dataModel.current.lastNameGen;
    let normal_cnt = dataModel.nameQueue.normal.length;
    if (normal_cnt > 0) {
        let first = dataModel.nameQueue.normal[0];
        when = new Date(first.ts * 1000);
    }

    let diff_gen = Date.now() - dataModel.current.lastNamePlay;
    let diff = Date.now() - when;

    let max_dur = 540000; // 9 minutes
    if (normal_cnt > 9) {
        max_dur = 420000; // 7 minutes
    }
    if (normal_cnt > 12) {
        max_dur = 240000; // 4 minutes
    }

    // A new name starts the max_dur clock itself when the queue is empty
    let new_diff = normal_cnt > 0 ? diff : 0;

    let status = dataModel.nameQueue.status;
    if (status === "PENDING" || status === "GENERATING" || status === "READY") {
        setNewNameEstimate(busyNameEstimate(new_diff / 1000, max_dur));
    }

    if (dataModel.nameQueue.status === "IDLE") {
        let low_cnt = dataModel.nameQueue.low.length;
        // console.log('--------------------------------------');
        // console.log("DEBUG: Name diff: ", diff, " ", dataModel.nameQueue.status);
        // console.log(max_dur - diff);
        // console.log(120000 - diff_gen);
        // console.log(dataModel.seconds_remaining * 1000);
        // console.log("diff_gen: ", diff_gen)
        // console.log("max_dur: ", max_dur)
        // console.log('--------------------------------------');

        // 240000 here (4 minutes) is because most songs take 2 minutes. 12000 (2 min) is really used to
        // control name gen
        let name_estimate = Math.round(Math.max(max_dur - diff, 240000 - diff_gen, dataModel.seconds_remaining * 1000) / 1000);
        if (normal_cnt == 0 && low_cnt == 0) {
            name_estimate = Math.max(Math.round((2100000 - diff) / 1000), dataModel.seconds_remaining);
        }

        setNameEstimate(name_estimate);
        setNewNameEstimate(Math.round(Math.max(max_dur - new_diff, 240000 - diff_gen, dataModel.seconds_remaining * 1000) / 1000));

        if (normal_cnt > 0 || low_cnt > 0) {
            if (diff > max_dur && diff_gen > 120000 && (dataModel.seconds_remaining < 60)) {
                console.log("Normal Generate names because of ", diff, max_dur);
                mymqtt.sendNameAction("GENERATE");
            }

            // If no names in queue but 35 min, Generate
        } else if (diff > 2100000 && (dataModel.seconds_remaining < 60)) {
            console.log("Generating empty name queue after 35 min");
            mymqtt.sendNameAction("GENERATE");
        }
    }
}

/**
 * Scans internal_songs for the first enabled entry whose scheduled time has
 * passed, plays it, and advances its next-play time by frequency_min.
 * Also pushes all other enabled songs forward by 2 minutes to avoid
 * back-to-back internal interruptions.  Returns the playlist name or "".
 */
function findNextInternal() {
    let answer = "";
    dataModel.internal_songs.forEach(function (s) {
        if (answer === "") {
            let diff = Date.now() - s.next;
            if (diff > 0 && s.enabled) {
                answer = s.playlist;
                s.next = moment().add(s.frequency_min, "minute").toDate();
            }
        }
    });

    let now_ts = moment();

    // Add time to avoid back to back
    if (answer != "") {
        dataModel.internal_songs.forEach(function (s) {
            if (answer != s.playlist && s.enabled) {
                s.next = moment(moment.max(now_ts, moment(s.next)))
                    .add(2, "minute")
                    .toDate();
            }
            // These two should be spaced
            if (answer === "Internal_Intro" && s.playlist === "Internal_Driveway") {
                s.next = moment().add(15, "minute").toDate();
            }
            // These two should be spaced
            if (answer === "Internal_Driveway" && s.playlist === "Internal_Intro") {
                s.next = moment().add(15, "minute").toDate();
            }
            console.log("DEBUG: ", s.playlist, ": ", s.next.toLocaleString("en-US", { timeStyle: "long" }));
        });
    }

    return answer;
}

/**
 * Main scheduling loop — called every ~0.5 s.
 * Throttles to at most one FPP command per 3 seconds, then:
 *   • Plays Internal_Midnight when the countdown clock reaches zero (only if
 *     this process saw it count down, so a restart doesn't replay it).
 *   • When FPP is idle: admin override → name-display → internal interstitial
 *     → top-voted song (priority order).
 *   • When FPP is playing: tracks seconds_remaining, resets name status after
 *     the name sequence finishes, and marks midnight as started.
 */
async function doScheduleCheck() {
    // Await 3 sec before scheduling again
    let diff = Date.now() - dataModel.health.lastSend;

    if (diff < 3000) {
        return 0;
    }

    if (!dataModel.current.enabled) {
        return 0;
    }

    dataModel.current.isDisplayHours = isDisplayHours();
    if (dataModel.current.isDisplayHours) {
        dataModel.playGoodnight = true;
    }
    let fppStatus = await fpp.getFppStatus();
    let currentSong = fppStatus.current_playlist;
    dataModel.current.song = currentSong.playlist;

    let sequence = "";
    if ("current_sequence" in fppStatus) {
        sequence = fppStatus.current_sequence;
    }
    dataModel.current.sequence = sequence;

    if (currentSong.playlist == "Internal_Good_Night") {
        dataModel.playGoodnight = false;
    }

    // Do Mindnight Prep

    // Do Midnight
    if (dataModel.clock.time <= 0 && dataModel.clock.seenCountdown && !dataModel.clock.startedMidnight
            && currentSong.playlist != "Internal_Midnight") {
        playNow("Internal_Midnight");
        return 0;
    }

    // Generate Midnight Names

    // If Idle
    if (currentSong.count == "0" || currentSong.playlist === "Internal_off") {
        dataModel.seconds_remaining = 0;

        //
        // Play Admin
        //
        if (dataModel.current.admin_song) {
            playNow(dataModel.current.admin_song);
            dataModel.current.admin_song = null;
            return 0;
        }

        //
        // Check if name ready
        //
        if ("READY" === dataModel.current.nameStatus) {
            playNow("Internal_Wish_Name");
            return 0;

            //
            // If in normal hours, play next vote
            //
        } else if (dataModel.current.isDisplayHours) {
            // Schedule next
            let song = findNextInternal();
            if (song != "") {
                playNow(song);
                return 0;
            } else {
                playTopVote();
                return 0;
            }

            //
            // Play Good night
            //

            //
            // play off
            //
        } else if (currentSong.playlist != "Internal_off") {
            let song = "Internal_off";
            if (dataModel.playGoodnight) {
                song = "Internal_Good_Night";
            }
            playNow(song);
            return 0;
        } else {
            return 0;
        }
    } else {
        // If NOT Idle
        dataModel.seconds_remaining = fppStatus.seconds_remaining;
        dataModel.current.idleDate = moment().toDate();
        if (dataModel.current.sequence === "Wish_Name.fseq") {
            dataModel.current.lastNamePlay = moment().toDate();
            if ("READY" === dataModel.current.nameStatus) {
                if (dataModel.seconds_remaining < 8 && dataModel.seconds_remaining > 2) {
                    // Waiting until last 10 seconds to hold names longer in the queue for website
                    console.log("Resetting name status after playing name");
                    mymqtt.sendNameAction("RESET");
                }
            }
        } else if (currentSong.playlist === "Internal_Midnight") {
            dataModel.clock.startedMidnight = true;
            if ("READY_MIDNIGHT" === dataModel.current.nameStatus) {
                mymqtt.sendNameAction("RESET");
            }
        }
    }

    return 0;
}

/** Starts a playlist on the main FPP display and notifies smart plugs. */
async function playNow(playlist) {
    dataModel.health.lastSend = Date.now();
    fpp.playNow(playlist);
    mymqtt.notifyPlugs();
}

/**
 * Plays the current top-voted song, or a random song from the full playlist
 * if no vote is pending.  Clears the topVote after consuming it.
 */
async function playTopVote() {
    // Assign Random.
    let pos = getRandomInt(dataModel.all_playlists.length);
    let song = dataModel.all_playlists[pos].name;

    if (dataModel.topVote.length > 0) {
        song = dataModel.topVote;
        dataModel.topVote = "";
    }
    return playNow(song);
}

/** Returns a random integer in [0, max). */
function getRandomInt(max) {
    return Math.floor(Math.random() * Math.floor(max));
}

//TODO: Move to use MQTT from clock
/**
 * Returns true when the light show should be running.
 * Active windows:
 *   • Nightly: 6:00–8:59 am and 5:00–10:59 pm every day in December
 *   • Christmas Eve (Dec 24) after 5 pm
 *   • Christmas morning (Dec 25) before 1 am
 *   • New Year's Eve (Dec 31) after 5 pm
 *   • New Year's Day (Jan 1) before 1 am
 *   • Always true when dataModel.current.debug is set
 */
function isDisplayHours() {
    let myTime = new Date();
    let hour = myTime.getHours();
    let month = myTime.getMonth() + 1;
    let day = myTime.getDate();

    //console.log("Month: ", month, ", Day: ", day, ", Hour: ", hour, myTime.getMinutes());

    if (month === 12 && day === 24 && hour > 17) {
        return true;
    }

    if (month === 12 && day === 31 && hour > 17) {
        return true;
    }

    if (dataModel.current.debug) {
        return true;
    }

    if (month === 12 && day === 25 && hour < 1) {
        return true;
    }

    if (month === 1 && day === 1 && hour < 1) {
        return true;
    }

    if (hour >= 6 && hour < 9) {
        return true;
    }

    if (hour >= 17 && hour < 23) {
        return true;
    }

    return false;
}

module.exports.isDisplayHours = isDisplayHours;
module.exports.doScheduleCheck = doScheduleCheck;
module.exports.playTopVote = playTopVote;
module.exports.doNameCheck = doNameCheck;
module.exports.clearStaleMidnight = clearStaleMidnight;
module.exports._resetMidnightTimer = () => { lastMidnightReset = 0; };
module.exports.findNextInternal = findNextInternal;
module.exports.setNameEstimate = setNameEstimate;
module.exports.setNewNameEstimate = setNewNameEstimate;
module.exports.busyNameEstimate = busyNameEstimate;
module.exports.getRandomInt = getRandomInt;
