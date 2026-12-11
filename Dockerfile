FROM node:20-bookworm

ENV DEBIAN_FRONTEND=noninteractive
ENV ANDROID_HOME=/opt/android-sdk
ENV BUILD_TOOLS_DIR=/opt/android-sdk/build-tools/34.0.0
ENV ANDROID_JAR=/opt/android-sdk/platforms/android-34/android.jar
ENV NODE_OPTIONS="--max-old-space-size=1024"
ENV PATH="${PATH}:${ANDROID_HOME}/cmdline-tools/latest/bin:${ANDROID_HOME}/platform-tools:${BUILD_TOOLS_DIR}"

WORKDIR /app

# Dependências do sistema para Java, zip/unzip, download e zipalign
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    openjdk-17-jdk-headless \
    unzip \
    wget \
    zipalign \
    && rm -rf /var/lib/apt/lists/*

# Instala Android SDK command-line tools, platform-tools, platform android-34 e build-tools 34.0.0
RUN mkdir -p ${ANDROID_HOME}/cmdline-tools \
    && wget -q https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip -O /tmp/cmdline-tools.zip \
    && unzip -q /tmp/cmdline-tools.zip -d ${ANDROID_HOME}/cmdline-tools \
    && mv ${ANDROID_HOME}/cmdline-tools/cmdline-tools ${ANDROID_HOME}/cmdline-tools/latest \
    && rm -f /tmp/cmdline-tools.zip \
    && yes | sdkmanager --sdk_root=${ANDROID_HOME} --licenses > /dev/null \
    && sdkmanager --sdk_root=${ANDROID_HOME} "platform-tools" "platforms;android-34" "build-tools;34.0.0" \
    && ls -la ${BUILD_TOOLS_DIR}/apksigner ${BUILD_TOOLS_DIR}/aapt2 ${BUILD_TOOLS_DIR}/d8

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

EXPOSE 3000

CMD ["npm", "start"]
