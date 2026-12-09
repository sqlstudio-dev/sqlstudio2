import {Config} from "@remotion/cli/config";
Config.setCodec("h264");
Config.setVideoImageFormat("jpeg");
if (process.env.REMOTION_BROWSER) Config.setBrowserExecutable(process.env.REMOTION_BROWSER);
